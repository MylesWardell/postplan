import assert from "node:assert/strict";

import { test, expect } from "vitest";

import type { Store, UploadContext, UploadInput } from "@postplan/store";
import { backfillDeadlines } from "@postplan/store-dynamodb/backfill-deadlines";
import { cleanupPlans } from "@postplan/store-dynamodb/cleanup";
import {
  available,
  findDynamoPublicVersion,
  claimExpiredPlan,
} from "@postplan/store-dynamodb/dynamo-drafts";
import type { DynamoPlan } from "@postplan/store-dynamodb/dynamo-drafts";
import { DynamoRateLimiter } from "@postplan/store-dynamodb/dynamo-rate-limit";

import { dynamoFixture, dynamoEndpoint } from "./fixture";

test.skipIf(!dynamoEndpoint)(
  "DynamoDB transactions, revocation, shared limits and retention cleanup",
  async () => {
    let now = Date.UTC(2026, 0, 1);
    let days = 90;
    const { db, store, close } = await dynamoFixture(
      () => now,
      () => days,
    );
    const objects = new Map<string, { html: string; modifiedAt: number }>();
    try {
      await store.accounts.seed({ bootstrapKey: "dynamo-owner" });
      const context: UploadContext = {
        apiKey: await store.accounts.findApiKey({ token: "dynamo-owner" }),
        putHtml: async (key, html) => {
          objects.set(key, { html, modifiedAt: now });
        },
        requestBaseUrl: "https://plans.example.com",
        sourceIp: "127.0.0.1",
        userAgent: null,
        requestId: null,
        maxHtmlBytes: 512 * 1024,
      };
      const upload = uploader(store, context);
      const html = "<!doctype html><title>Dynamo</title><p>Hello</p>";
      const first = await upload({ html });
      expect(first.ok).toBe(true);
      const id = first.draftId;
      const concurrent = await Promise.all(
        Array.from({ length: 6 }, () => upload({ html, draftId: id })),
      );
      expect(concurrent.map((x) => x.versionNumber).toSorted((a, b) => a - b)).toEqual([
        2, 3, 4, 5, 6, 7,
      ]);
      expect(
        (await store.drafts.detail({ accountId: "acct_bootstrap", draftId: id, context }))!
          .versions[0]?.versionNumber,
      ).toBe(7);
      expect(
        (
          await store.drafts.list({
            accountId: "acct_bootstrap",
            context,
            limit: 10,
            status: "all",
          })
        ).drafts[0]?.latestVersionNumber,
      ).toBe(7);
      const identities = await Promise.all(
        Array.from({ length: 4 }, () =>
          store.accounts.findOrCreateIdentity({ provider: "test", subject: "same-user" }),
        ),
      );
      expect(new Set(identities.map((x) => x.accountId)).size).toBe(1);
      const other = await store.accounts.createApiKey({
        accountId: identities[0]!.accountId,
        name: "other",
      });
      expect(await store.accounts.findApiKey({ token: other.token })).not.toBeNull();
      expect(
        await store.accounts.revokeApiKey({
          accountId: identities[0]!.accountId,
          id: other.apiKey.id,
        }),
      ).toBe(true);
      expect(await store.accounts.findApiKey({ token: other.token })).toBeNull();
      const userKey = await store.accounts.createApiKey({
        accountId: "acct_bootstrap",
        name: "user",
      });
      await store.accounts.revokeApiKey({ accountId: "acct_bootstrap", id: "key_bootstrap" });
      await store.accounts.seed({ bootstrapKey: "dynamo-owner" });
      expect(await store.accounts.findApiKey({ token: "dynamo-owner" })).toBeNull();
      await store.accounts.seed({ bootstrapKey: "rotated" });
      expect(await store.accounts.findApiKey({ token: "dynamo-owner" })).toBeNull();
      context.apiKey = await store.accounts.findApiKey({ token: "rotated" });
      expect(context.apiKey).not.toBeNull();
      expect(await store.accounts.findApiKey({ token: userKey.token })).not.toBeNull();

      const limiterA = new DynamoRateLimiter(db, "test", { maxRequests: 3, window: 1000 });
      const limiterB = new DynamoRateLimiter(db, "test", { maxRequests: 3, window: 1000 });
      const limits = await Promise.all(
        Array.from({ length: 10 }, (_, i) => (i % 2 ? limiterA : limiterB).limit("same")),
      );
      expect(limits.filter((x) => x.success)).toHaveLength(3);
      now += 1000;
      expect((await limiterA.limit("same")).success).toBe(true);

      now += 89 * 86400_000;
      await upload({ html, draftId: id });
      await upload({ html, draftId: id });
      await upload({ html, draftId: id });
      expect(
        await db.query({
          TableName: db.tables.records,
          ConsistentRead: true,
          Limit: 2,
          KeyConditionExpression: "draftId = :id AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":id": id, ":prefix": "VERSION#" },
        }),
      ).toHaveLength(10);
      const fresh = await db.get<DynamoPlan>(db.tables.plans, { draftId: id });
      const staleSnapshot = {
        ...fresh!,
        lastUploadedAt: fresh!.lastUploadedAt - 90 * 86400,
        expiresAt: now,
        revision: fresh!.revision - 1,
      };
      expect(await claimExpiredPlan(db, staleSnapshot)).toBe(false);
      now += 2 * 86400_000;
      expect((await findDynamoPublicVersion(db, id, 1)).version?.versionNumber).toBe(1);
      days = 1;
      expect((await findDynamoPublicVersion(db, id)).draft).not.toBeNull();
      now = fresh!.expiresAt!;
      expect((await findDynamoPublicVersion(db, id)).draft).toBeNull();
      expect(
        (
          await store.drafts.list({
            accountId: "acct_bootstrap",
            context,
            limit: 10,
            status: "all",
          })
        ).drafts,
      ).toHaveLength(0);
      expect(await store.drafts.totals({ accountId: "acct_bootstrap" })).toEqual({
        drafts: 0,
        published: 0,
        versions: 0,
      });
      await assert.rejects(upload({ html, draftId: id }), /not found/);
      days = 0;
      expect((await findDynamoPublicVersion(db, id)).draft).toBeNull();

      let failDelete = false;
      const storage = {
        async deletePrefix(prefix: string) {
          if (failDelete) {
            const firstKey = [...objects.keys()].find((key) => key.startsWith(prefix));
            if (firstKey) {
              objects.delete(firstKey);
            }
            throw new Error("Injected S3 deletion failure");
          }
          for (const key of objects.keys()) {
            if (key.startsWith(prefix)) {
              objects.delete(key);
            }
          }
        },
        async listObjects() {
          return {
            objects: [...objects].map(([key, value]) => ({ key, modifiedAt: value.modifiedAt })),
          };
        },
        async deleteObject(key: string) {
          objects.delete(key);
        },
      };
      await cleanupPlans(db, storage);
      expect((await db.get<DynamoPlan>(db.tables.plans, { draftId: id }))?.state).toBe("DELETING");
      days = 0;
      expect((await findDynamoPublicVersion(db, id)).draft).toBeNull();
      now += 86400_000;
      failDelete = true;
      await assert.rejects(cleanupPlans(db, storage), /Injected/);
      expect((await db.get<DynamoPlan>(db.tables.plans, { draftId: id }))?.state).toBe("DELETING");
      failDelete = false;
      await cleanupPlans(db, storage);
      expect(objects.size).toBe(0);
      const tombstone = await db.get<DynamoPlan>(db.tables.plans, { draftId: id });
      expect(tombstone?.state).toBe("DELETED");
      expect(tombstone?.ttlAt).toBe(Math.floor(now / 1000) + 7 * 86400);
      expect(
        await db.query({
          TableName: db.tables.records,
          KeyConditionExpression: "draftId = :id",
          ExpressionAttributeValues: { ":id": id },
        }),
      ).toHaveLength(0);
      await cleanupPlans(db, storage);
      expect((await db.get<DynamoPlan>(db.tables.plans, { draftId: id }))?.ttlAt).toBeDefined();
    } finally {
      await close();
    }
  },
  30_000,
);

test.skipIf(!dynamoEndpoint)(
  "abandoned uploads cannot publish after their lease and are reconciled without expiring active plans",
  async () => {
    let now = Date.UTC(2026, 0, 1);
    const { db, store, close } = await dynamoFixture(
      () => now,
      () => 0,
    );
    const objects = new Map<string, number>();
    let mode: "ok" | "fail" | "late" = "ok";
    try {
      await store.accounts.seed({ bootstrapKey: "intent-owner" });
      const upload = uploader(store, {
        apiKey: await store.accounts.findApiKey({ token: "intent-owner" }),
        putHtml: async (key) => {
          if (mode === "fail") {
            throw new Error("Injected upload failure");
          }
          objects.set(key, now);
          if (mode === "late") {
            now += 301_000;
          }
        },
        requestBaseUrl: "https://plans.example.com",
        sourceIp: "127.0.0.1",
        userAgent: null,
        requestId: null,
        maxHtmlBytes: 512 * 1024,
      });
      const html = "<!doctype html><title>Intent</title><p>Hello</p>";
      const first = await upload({ html });
      mode = "fail";
      await assert.rejects(upload({ html, draftId: first.draftId }), /Injected/);
      mode = "late";
      await assert.rejects(upload({ html, draftId: first.draftId }), /not found/);
      await assert.rejects(upload({ html }), /not found/);
      expect(objects.size).toBe(3);
      now += 86400_000;
      const storage = {
        async deletePrefix(prefix: string) {
          for (const key of objects.keys()) {
            if (key.startsWith(prefix)) {
              objects.delete(key);
            }
          }
        },
        async deleteObject(key: string) {
          objects.delete(key);
        },
        async listObjects() {
          return { objects: [...objects].map(([key, modifiedAt]) => ({ key, modifiedAt })) };
        },
      };
      await cleanupPlans(db, storage);
      expect(objects.size).toBe(1);
      const intents = await db.query<{ status: string }>({
        TableName: db.tables.records,
        ConsistentRead: true,
        KeyConditionExpression: "draftId = :id AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: { ":id": first.draftId, ":prefix": "INTENT#" },
      });
      expect(intents).toHaveLength(1);
      expect(intents[0]?.status).toBe("COMMITTED");
      expect((await findDynamoPublicVersion(db, first.draftId)).version?.versionNumber).toBe(1);
      now += 86400_000;
      await cleanupPlans(db, storage);
      expect(objects.size).toBe(1);
    } finally {
      await close();
    }
  },
  30_000,
);

test.skipIf(!dynamoEndpoint)("publication, title ownership and deadline changes", async () => {
  let now = Date.UTC(2026, 0, 1) + 123;
  let days = 1;
  const { db, store, close } = await dynamoFixture(
    () => now,
    () => days,
  );
  try {
    await store.accounts.seed({ bootstrapKey: "owner" });
    let crossCutoff = false;
    const context: UploadContext = {
      apiKey: await store.accounts.findApiKey({ token: "owner" }),
      putHtml: async () => {
        if (crossCutoff) {
          now++;
        }
      },
      requestBaseUrl: "https://plans.example.com",
      sourceIp: null,
      userAgent: null,
      requestId: null,
      maxHtmlBytes: 512 * 1024,
    };
    const upload = uploader(store, context);
    const html = "<!doctype html><title>Original</title><p>Hello</p>";
    const first = await upload({ html });
    const { draftId } = first;
    const accountId = "acct_bootstrap";
    const target = { accountId, draftId };
    const list = (q?: string) =>
      store.drafts.list({ accountId, context, limit: 25, status: "all", q });
    const detail = () => store.drafts.detail({ ...target, context });
    expect(first).toMatchObject({ disabled: false, expiresAt: now + 86_400_000 });
    await store.drafts.update({
      ...target,
      values: { title: "Editorial", disabledAt: new Date(now) },
    });
    now++;
    // Simulate an optimistic retry after the transaction already succeeded.
    // The receipt must report the visibility and deadline committed with the version.
    const transact = db.transact.bind(db);
    db.transact = async (items, token) => {
      await transact(items, token);
      if (items.some((item) => item.Update?.Key?.sk?.startsWith("INTENT#"))) {
        db.transact = transact;
        await store.drafts.update({ ...target, values: { disabledAt: null } });
        throw Object.assign(new Error("Retry"), { name: "TransactionConflictException" });
      }
    };
    const second = await upload({ draftId, html: html.replace("Original", "Revision") });
    const deadline = now + 86_400_000;
    expect(second).toMatchObject({ title: "Editorial", disabled: true, expiresAt: deadline });
    expect(second.warnings).toContain("Public access is disabled.");
    expect((await detail())?.draft.disabled).toBe(false);
    await store.drafts.update({ ...target, values: { disabledAt: new Date(now) } });
    expect((await list("editorial")).drafts[0]).toMatchObject({
      titleOverridden: true,
      disabled: true,
      expiresAt: deadline,
      latestVersionAt: new Date(now),
    });
    expect((await list("revision")).drafts).toHaveLength(0);
    expect((await findDynamoPublicVersion(db, draftId)).draft).toBeNull();
    expect((await findDynamoPublicVersion(db, draftId, 1)).draft).toBeNull();
    await store.drafts.update({ ...target, values: { useDocumentTitle: true, disabledAt: null } });
    expect((await detail())?.draft).toMatchObject({
      title: "Revision",
      titleOverridden: false,
      disabled: false,
    });
    expect((await upload({ draftId, html: "<!doctype html><p>Without title</p>" })).title).toBe(
      "Revision",
    );
    days = 120;
    now = deadline - 1;
    expect((await findDynamoPublicVersion(db, draftId, 1)).draft).not.toBeNull();
    expect((await detail())?.draft.expiresAt).toBe(deadline);
    crossCutoff = true;
    await assert.rejects(upload({ draftId, html }), /not found/);
    expect(now).toBe(deadline);
    expect((await findDynamoPublicVersion(db, draftId)).draft).toBeNull();
    expect((await findDynamoPublicVersion(db, draftId, 1)).draft).toBeNull();
    expect(await detail()).toBeNull();
    expect((await list()).drafts).toHaveLength(0);
    expect(await store.drafts.totals({ accountId })).toEqual({
      drafts: 0,
      published: 0,
      versions: 0,
    });
    days = 0;
    now++;
    await assert.rejects(upload({ draftId, html }), /not found/);
    await assert.rejects(
      store.drafts.update({ ...target, values: { title: "late" } }),
      /not found/,
    );
    const permanent = await upload({ html });
    expect(permanent.expiresAt).toBeNull();
    days = 1;
    now += 365 * 86_400_000;
    expect((await findDynamoPublicVersion(db, permanent.draftId)).draft).not.toBeNull();
    const renewed = await upload({ html, draftId: permanent.draftId });
    expect(renewed.expiresAt).toBe(now + 86_400_000);
    // First publish attempt conflicts at the cutoff. The retry cannot renew an expired ID.
    crossCutoff = false;
    now = renewed.expiresAt! - 1;
    db.transact = async (items, token) => {
      if (items.some((item) => item.Update?.Key?.sk?.startsWith("INTENT#"))) {
        db.transact = transact;
        now++;
        throw Object.assign(new Error("Retry"), { name: "TransactionConflictException" });
      }
      await transact(items, token);
    };
    await assert.rejects(upload({ html, draftId: permanent.draftId }), /not found/);
    expect(
      (await db.get<DynamoPlan>(db.tables.plans, { draftId: permanent.draftId }))?.versionCount,
    ).toBe(2);
  } finally {
    await close();
  }
});

test.skipIf(!dynamoEndpoint)(
  "legacy deadline preview and conditional backfill are repeatable",
  async () => {
    const now = Date.UTC(2026, 0, 1);
    let days = 1;
    const { db, close } = await dynamoFixture(
      () => now,
      () => days,
    );
    try {
      const legacy = { state: "ACTIVE", lastUploadedAt: now / 1000 - 86400, revision: 2 };
      const read = (draftId: string) => db.get<DynamoPlan>(db.tables.plans, { draftId });
      await db.put(db.tables.plans, { ...legacy, draftId: "expired" });
      await db.put(db.tables.plans, { ...legacy, draftId: "eligible", lastUploadedAt: now / 1000 });
      await db.put(db.tables.plans, { ...legacy, draftId: "claimed", state: "DELETING" });
      await db.put(db.tables.plans, { ...legacy, draftId: "permanent", expiresAt: null });
      expect(await backfillDeadlines(db)).toEqual({
        active: 3,
        missing: 2,
        expired: 1,
        permanent: 1,
        written: 0,
      });
      expect((await read("expired"))?.expiresAt).toBeUndefined();
      expect(available(db, await read("eligible"))).toBe(false);
      expect(await claimExpiredPlan(db, (await read("expired"))!)).toBe(false);
      expect(await backfillDeadlines(db, true)).toMatchObject({ written: 2 });
      expect(await read("eligible")).toMatchObject({ expiresAt: now + 86_400_000, revision: 3 });
      expect(available(db, await read("eligible"))).toBe(true);
      expect((await read("claimed"))?.expiresAt).toBeUndefined();
      days = 0;
      expect(await backfillDeadlines(db, true)).toMatchObject({
        missing: 0,
        written: 0,
        expired: 1,
      });
      expect((await read("expired"))?.expiresAt).toBe(now);
      await db.put(db.tables.plans, { ...legacy, draftId: "zero" });
      expect(await backfillDeadlines(db, true)).toMatchObject({ written: 1, permanent: 2 });
      expect((await read("zero"))?.expiresAt).toBeNull();
    } finally {
      await close();
    }
  },
);

function uploader(store: Store, context: UploadContext) {
  return async (input: UploadInput) => {
    const result = await store.drafts.upload({ context, input });
    assert.ok(result.ok);
    return result;
  };
}

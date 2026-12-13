import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeEach, afterEach, expect, test } from "vitest";

import type { UploadContext } from "@postplan/store";
import { statement } from "@postplan/store-drizzle/database";
import {
  accounts,
  apiKeys,
  identities,
  draftVersions,
  drafts,
  pendingUploads,
  uploadEvents,
} from "@postplan/store-drizzle/schema";

import { deadlineSql } from "../deploy/deadlines";
import applicationSchema from "../deploy/schema.sql?raw";
import { applicationStorage } from "../src/application-storage";
import { cleanup } from "../src/cleanup";
import { assertSqliteDatabase } from "../src/configuration";
import { createCloudflareStore, createDatabase } from "../src/database";
import { fixtureMigrations } from "../src/fixture-migrations";

test("Cloudflare only accepts SQLite", () => {
  expect(() => assertSqliteDatabase(undefined)).not.toThrow();
  expect(() => assertSqliteDatabase("sqlite")).not.toThrow();
  for (const selected of ["dynamodb", "sqlite,dynamodb", "", "postgres"]) {
    expect(() => assertSqliteDatabase(selected)).toThrow("must be sqlite");
  }
});

beforeEach(async () => {
  await env.POSTPLAN_DB.batch(
    fixtureMigrations.map((statement) => env.POSTPLAN_DB.prepare(statement)),
  );
  await env.POSTPLAN_DB.batch(
    applicationSchema
      .split(";")
      .filter((s) => s.trim())
      .map((s) => env.POSTPLAN_DB.prepare(s)),
  );
});
afterEach(() => reset());

test("expired drafts stop serving before bounded cleanup removes objects and preserves reservations", async () => {
  const { store, context, db } = await fixture();
  const storage = applicationStorage(env.POSTPLAN_DB, env.HTML_BUCKET);
  const result = await store.drafts.upload({
    context: { ...context, putHtml: (key, html) => storage.putHtml(key, html) },
    input: { html: "<!doctype html><title>Expiry</title><p>Old</p>" },
  });
  if (!result.ok) {
    throw new Error("Upload failed");
  }
  expect(result.expiresAt).toBeGreaterThan(Date.now());
  await db.update(drafts).set({ expiresAt: Date.now() });
  expect((await store.drafts.findPublicVersion({ draftId: result.draftId })).draft).toBeNull();
  const now = Date.now();
  await cleanup(env, now);
  expect((await env.HTML_BUCKET.list()).objects).toHaveLength(1);
  await cleanup(env, now + 60001);
  expect((await env.HTML_BUCKET.list()).objects).toHaveLength(0);
  expect(await db.select().from(draftVersions)).toHaveLength(0);
  expect(
    await env.POSTPLAN_DB.prepare("SELECT writes FROM application_budget").first("writes"),
  ).toBe(1);
});

async function fixture() {
  const { store } = createCloudflareStore(env);
  await store.initialize({ bootstrapKey: "d1-test" });
  const context: UploadContext = {
    apiKey: await store.accounts.findApiKey({ token: "d1-test" }),
    sourceIp: "192.0.2.1",
    userAgent: "test",
    requestId: "test",
    maxHtmlBytes: 512 * 1024,
    publicBaseUrl: "https://plans.example.com",
    requestBaseUrl: "https://plans.example.com",
    putHtml: async () => {},
  };
  return { store, context, db: createDatabase(env.POSTPLAN_DB) };
}

test("expiry during PUT fences publication and stays final after a policy change", async () => {
  const { store, context, db } = await fixture();
  const input = { html: "<!doctype html><title>Draft</title><p>A</p>" };
  const first = await store.drafts.upload({ context, input });
  if (!first.ok) {
    throw new Error("Upload failed");
  }
  const { draftId } = first;
  const accountId = "acct_bootstrap";
  await expect(
    store.drafts.upload({
      context: {
        ...context,
        putHtml: async () => {
          await db.update(drafts).set({ expiresAt: Date.now() });
        },
      },
      input: { ...input, draftId },
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await db.select().from(draftVersions)).toHaveLength(1);
  const before = process.env.PLAN_RETENTION_DAYS;
  try {
    for (const days of ["365", "0"]) {
      process.env.PLAN_RETENTION_DAYS = days;
      const api = createCloudflareStore(env).store.drafts;
      expect((await api.findPublicVersion({ draftId, versionNumber: 1 })).version).toBeNull();
      expect(await api.detail({ accountId, context, draftId })).toBeNull();
      expect(await api.totals({ accountId })).toEqual({ drafts: 0, published: 0, versions: 0 });
      expect(
        (await api.list({ accountId, context, status: "all", limit: 10 })).drafts,
      ).toHaveLength(0);
      await expect(
        api.update({ accountId, draftId, values: { title: "Restore" } }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(api.upload({ context, input: { ...input, draftId } })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    }
    const api = createCloudflareStore(env).store.drafts;
    expect(await api.upload({ context, input })).toMatchObject({ ok: true, expiresAt: null });
    await cleanup(env, Date.now() + 86400000);
    expect((await api.totals({ accountId })).published).toBe(1);
    expect(
      (await db.select().from(drafts).where(eq(drafts.id, draftId)))[0]?.deletedAt,
    ).toBeTruthy();
  } finally {
    if (before === undefined) {
      delete process.env.PLAN_RETENTION_DAYS;
    } else {
      process.env.PLAN_RETENTION_DAYS = before;
    }
  }
});

test("a writer cannot publish after its lease lapses", async () => {
  const { store, context, db } = await fixture();
  await expect(
    store.drafts.upload({
      input: { html: "<!doctype html><title>Late</title><p>Late</p>" },
      context: {
        ...context,
        putHtml: async (key, html) => {
          await env.HTML_BUCKET.put(key, html);
          await db.update(pendingUploads).set({ leaseUntil: Date.now() });
        },
      },
    }),
  ).rejects.toThrow();
  expect(await db.select().from(drafts)).toHaveLength(0);
  expect(await db.select().from(pendingUploads)).toHaveLength(1);
  expect((await env.HTML_BUCKET.list()).objects).toHaveLength(1);
});

test("D1 legacy rows fail closed until a one-time backfill under the prior policy", async () => {
  const { store, context, db } = await fixture();
  const result = await store.drafts.upload({
    context,
    input: { html: "<!doctype html><title>Old</title><p>Old</p>" },
  });
  if (!result.ok) {
    throw new Error("Upload failed");
  }
  const { draftId } = result;
  const old = Date.now() - 100 * 86400000;
  await db.update(draftVersions).set({ createdAt: new Date(old) });
  await db.update(drafts).set({ expiresAt: null });
  expect((await store.drafts.findPublicVersion({ draftId })).draft).toBeNull();
  const preview = () => env.POSTPLAN_DB.prepare(deadlineSql("90", false)).first();
  expect(await preview()).toEqual({ eligible: 1, expired: 1, missing_version: 0 });
  await env.POSTPLAN_DB.prepare(deadlineSql("90", true)).run();
  await env.POSTPLAN_DB.prepare(deadlineSql("0", true)).run();
  expect(await preview()).toEqual({ eligible: 0, expired: 0, missing_version: 0 });
  expect((await db.select().from(drafts))[0]?.expiresAt).toBe(old + 90 * 86400000);
  expect((await store.drafts.findPublicVersion({ draftId })).draft).toBeNull();
});

test("D1 shares account lifecycle and preserves identity under concurrent first logins", async () => {
  const { store, db } = await fixture();
  await store.initialize({ bootstrapKey: "d1-test" });
  expect(await store.accounts.findApiKey({ token: "postplan-public-upload-sentinel" })).toBeNull();
  const key = await store.accounts.createApiKey({ accountId: "acct_bootstrap", name: "Test" });
  expect(await store.accounts.findApiKey({ token: key.token })).not.toBeNull();
  expect(await store.accounts.revokeApiKey({ accountId: "other", id: key.apiKey.id })).toBe(false);
  expect(
    await store.accounts.revokeApiKey({ accountId: "acct_bootstrap", id: key.apiKey.id }),
  ).toBe(true);
  expect(await store.accounts.findApiKey({ token: key.token })).toBeNull();
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      store.accounts.findOrCreateIdentity({
        provider: "test",
        subject: "user",
        profile: { piiSubject: "stable", email: "test@example.com" },
      }),
    ),
  );
  expect(new Set(results.map((row) => row.accountId)).size).toBe(1);
  expect(await db.select().from(accounts)).toHaveLength(2);
  const updated = await store.accounts.findOrCreateIdentity({ provider: "test", subject: "user" });
  expect(updated.email).toBeNull();
  expect((await db.select().from(identities))[0]?.piiSubject).toBe("stable");
});

test("D1 serializes version allocation, latest pointers and typed metadata", async () => {
  const { store, context } = await fixture();
  const input = {
    html: "<!doctype html><title>Versions</title><p>Content</p>",
    metadata: { gitDirty: true },
  };
  const first = await store.drafts.upload({ context, input });
  if (!first.ok) {
    throw new Error("Upload failed");
  }
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      store.drafts.upload({ context, input: { ...input, draftId: first.draftId } }),
    ),
  );
  expect(results.map((row) => (row.ok ? row.versionNumber : -1)).sort((a, b) => a - b)).toEqual([
    2, 3, 4, 5, 6, 7,
  ]);
  const { drafts: listed } = await store.drafts.list({
    accountId: "acct_bootstrap",
    context,
    limit: 10,
    status: "all",
  });
  expect(listed[0]?.latestVersionNumber).toBe(7);
  expect(listed[0]?.versionCount).toBe(7);
  expect(listed[0]?.createdAt).toBeInstanceOf(Date);
  expect(await store.drafts.totals({ accountId: "acct_bootstrap" })).toEqual({
    drafts: 1,
    published: 1,
    versions: 7,
  });
  const found = await store.drafts.findPublicVersion({ draftId: first.draftId });
  expect(found.version?.gitDirty).toBe(true);
  expect(found.version?.externalImageHosts).toEqual([]);
});

test("D1 rejects ownership/deletion races and rolls back every dependent write", async () => {
  const { store, context, db } = await fixture();
  const input = { html: "<!doctype html><title>Race</title><p>Content</p>" };
  const first = await store.drafts.upload({ context, input });
  if (!first.ok) {
    throw new Error("Upload failed");
  }
  await expect(
    store.drafts.upload({
      context: { ...context, apiKey: null },
      input: { ...input, draftId: first.draftId },
    }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(
    store.drafts.upload({
      context: {
        ...context,
        putHtml: async () => {
          await store.drafts.update({
            accountId: "acct_bootstrap",
            draftId: first.draftId,
            values: { deletedAt: new Date() },
          });
        },
      },
      input: { ...input, draftId: first.draftId },
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await db.select().from(draftVersions)).toHaveLength(1);
  expect(await db.select().from(uploadEvents)).toHaveLength(1);
  await expect(
    db.atomic([
      statement(db.insert(accounts).values({ id: "rollback", name: "Rollback" })),
      statement(
        db.insert(apiKeys).values({ id: "bad", name: "Bad", accountId: "missing", keyHash: "bad" }),
      ),
    ]),
  ).rejects.toThrow();
  expect(await db.select().from(accounts).where(eq(accounts.id, "rollback"))).toHaveLength(0);
});

test("the shared store delegates rate limits to Durable Objects", async () => {
  const { store } = createCloudflareStore(env);
  const input = { namespace: "upload", key: "client", rule: { window: 60_000, maxRequests: 2 } };
  expect((await store.rateLimit(input)).success).toBe(true);
  expect((await createCloudflareStore(env).store.rateLimit(input)).success).toBe(true);
  expect((await store.rateLimit(input)).success).toBe(false);
});

test("D1 rejects unauthenticated uploads before writes and keeps legacy drafts read-only", async () => {
  const { store, context, db } = await fixture();
  let writes = 0;
  const authenticated = {
    ...context,
    putHtml: async () => {
      writes++;
    },
  };
  const input = { html: "<!doctype html><title>Legacy</title><p>Preserved</p>" };
  await expect(
    store.drafts.upload({ context: { ...authenticated, apiKey: null }, input }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(writes).toBe(0);
  expect(await db.select().from(drafts)).toHaveLength(0);
  expect(await db.select().from(draftVersions)).toHaveLength(0);
  const first = await store.drafts.upload({ context: authenticated, input });
  if (!first.ok) {
    throw new Error("Upload failed");
  }
  await db.insert(accounts).values({ id: "acct_public_upload", name: "Public Uploads" });
  await db
    .update(drafts)
    .set({ accountId: "acct_public_upload" })
    .where(eq(drafts.id, first.draftId));
  const key = await store.accounts.createApiKey({
    accountId: "acct_public_upload",
    name: "legacy",
  });
  expect(await store.accounts.findApiKey({ token: key.token })).toBeNull();
  for (const apiKey of [
    null,
    context.apiKey,
    { ...context.apiKey!, accountId: "acct_public_upload" },
  ]) {
    await expect(
      store.drafts.upload({
        context: { ...authenticated, apiKey },
        input: { ...input, draftId: first.draftId },
      }),
    ).rejects.toMatchObject({ code: apiKey === context.apiKey ? "NOT_FOUND" : "UNAUTHORIZED" });
  }
  expect(writes).toBe(1);
  expect(await db.select().from(draftVersions)).toHaveLength(1);
  expect((await store.drafts.findPublicVersion({ draftId: first.draftId })).draft?.accountId).toBe(
    "acct_public_upload",
  );
});

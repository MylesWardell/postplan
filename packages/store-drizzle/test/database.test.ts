import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { test } from "vitest";

import { createDrizzleStore } from "@postplan/store-drizzle";
import {
  createApiKey,
  findApiKeyByToken,
  findOrCreateAccountForIdentity,
  revokeApiKey,
  seedAccounts,
} from "@postplan/store-drizzle/account-queries";
import { createDatabase } from "@postplan/store-drizzle/client";
import { finalizePrepared, statement } from "@postplan/store-drizzle/database";
import { inventory } from "@postplan/store-drizzle/inventory";
import { migrateDatabase } from "@postplan/store-drizzle/migrate";
import * as schema from "@postplan/store-drizzle/schema";

test("reset restores a migrated draft's original label after repeated edits", async () => {
  const { db, client } = createDatabase(":memory:");
  const { store, close } = createDrizzleStore(db);
  try {
    migrateDatabase(db);
    await store.initialize({ bootstrapKey: "migration-test" });
    const owner = { accountId: "acct_bootstrap", draftId: "legacy" };
    db.insert(schema.drafts)
      .values({ id: owner.draftId, accountId: owner.accountId, title: "Original" })
      .run();
    for (const title of ["First edit", "Second edit"]) {
      await store.drafts.update({ ...owner, values: { title } });
    }
    await store.drafts.update({ ...owner, values: { useDocumentTitle: true } });
    assert.equal(db.select().from(schema.drafts).get()?.title, "Original");
  } finally {
    close();
    client.close();
  }
});

test("inventory can resume safely after a failed PUT or lost publication response", async () => {
  const { db, client } = createDatabase(":memory:");
  const { store, close } = createDrizzleStore(db);
  try {
    migrateDatabase(db);
    await store.initialize({ bootstrapKey: "inventory-test" });
    const keys: string[] = [];
    const context = {
      apiKey: await store.accounts.findApiKey({ token: "inventory-test" }),
      requestBaseUrl: "https://plans.example",
      maxHtmlBytes: 512000,
      requestId: null,
      sourceIp: null,
      userAgent: null,
      putHtml: async (key: string) => {
        keys.push(key);
      },
    };
    const input = { html: "<!doctype html><title>Document</title><p>Text</p>" };
    await assert.rejects(
      store.drafts.upload({
        input,
        context: {
          ...context,
          putHtml: async (key) => {
            await context.putHtml(key);
            throw new Error("Uncertain PUT");
          },
        },
      }),
    );
    const commit = db.atomic.bind(db);
    db.atomic = async (...args) => {
      await commit(...args);
      throw new Error("Lost response");
    };
    await assert.rejects(store.drafts.upload({ input, context }));
    assert.equal(db.select().from(schema.draftVersions).all().length, 1);
    assert.equal(db.select().from(schema.pendingUploads).all().length, 1);
    const untracked = "drafts/old';DROP TABLE drafts;--";
    const page = {
      IsTruncated: true,
      NextContinuationToken: "resume",
      Contents: [
        ...[...keys, untracked].map((Key) => ({ Key, LastModified: "2020-01-01T00:00:00Z" })),
        { Key: "drafts/new", LastModified: new Date().toISOString() },
      ],
    };
    const { query, cursor } = inventory(page);
    assert.equal(cursor, "resume");
    const report = () =>
      client
        .query<{ object_key: string }, []>(query)
        .all()
        .map((row) => row.object_key)
        .sort();
    assert.deepEqual(report(), [untracked]);
    db.update(schema.pendingUploads).set({ leaseUntil: 1 }).run();
    assert.deepEqual(report(), [keys[0]!, untracked].sort());
    assert.deepEqual(report(), [keys[0]!, untracked].sort());
    assert.throws(() => inventory({ ...page, NextContinuationToken: undefined }));
    assert.equal(db.select().from(schema.draftVersions).all().length, 1);
  } finally {
    close();
    client.close();
  }
});

test("SQLite survives reopen and rolls back a failed transaction", async () => {
  const directory = mkdtempSync(join(tmpdir(), "postplan-sqlite-"));
  const filename = join(directory, "postplan.sqlite");
  let connection = createDatabase(filename);
  try {
    migrateDatabase(connection.db);
    await seedAccounts(connection.db, "persistent-key");
    await assert.rejects(
      connection.db.atomic([
        statement(
          connection.db.insert(schema.accounts).values({ id: "rolled-back", name: "Rollback" }),
        ),
        statement(
          connection.db
            .insert(schema.apiKeys)
            .values({ id: "invalid", name: "Invalid", accountId: "missing", keyHash: "hash" }),
        ),
      ]),
    );
    connection.client.close();
    connection = createDatabase(filename);
    assert.equal(
      (await findApiKeyByToken(connection.db, "persistent-key"))?.accountId,
      "acct_bootstrap",
    );
    assert.equal(
      connection.db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.id, "rolled-back"))
        .all().length,
      0,
    );
    assert.ok(connection.db.select().from(schema.accounts).get()?.createdAt instanceof Date);
    assert.deepEqual(connection.client.query("PRAGMA integrity_check").get(), {
      integrity_check: "ok",
    });
    assert.deepEqual(connection.client.query("PRAGMA foreign_key_check").all(), []);
  } finally {
    finalizePrepared(connection.db);
    connection.client.close();
    // Release Drizzle's temporary prepared statements before deleting the file on Windows.
    Bun.gc(true);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("migrations, bootstrap keys, revocation and identity updates use SQLite semantics", async () => {
  const { db, client } = createDatabase(":memory:");
  try {
    migrateDatabase(db);
    migrateDatabase(db);
    await seedAccounts(db, "bootstrap-test");
    await seedAccounts(db, "bootstrap-test");
    assert.equal((await findApiKeyByToken(db, "bootstrap-test"))?.accountId, "acct_bootstrap");
    assert.equal(await findApiKeyByToken(db, "postplan-public-upload-sentinel"), null);
    const key = await createApiKey(db, "acct_bootstrap", "test");
    const { store } = createDrizzleStore(db);
    assert.equal(await revokeApiKey(db, "acct_bootstrap", "key_bootstrap"), true);
    await store.initialize({ bootstrapKey: "bootstrap-test" });
    await store.accounts.seed({ bootstrapKey: "bootstrap-test" });
    assert.equal(await findApiKeyByToken(db, "bootstrap-test"), null);
    await store.accounts.seed({ bootstrapKey: "replacement" });
    await store.initialize({ bootstrapKey: "bootstrap-test" });
    assert.equal(await findApiKeyByToken(db, "bootstrap-test"), null);
    assert.equal((await findApiKeyByToken(db, "replacement"))?.id, "key_bootstrap");
    assert.equal(await revokeApiKey(db, "someone-else", key.apiKey.id), false);
    const lastUsed = () =>
      db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, key.apiKey.id)).get()
        ?.lastUsedAt;
    assert.deepEqual(Object.keys((await findApiKeyByToken(db, key.token))!).toSorted(), [
      "accountId",
      "accountName",
      "id",
      "name",
    ]);
    const recorded = lastUsed();
    assert.ok(recorded instanceof Date);
    const stale = new Date(recorded.getTime() - 30_000);
    db.update(schema.apiKeys)
      .set({ lastUsedAt: stale })
      .where(eq(schema.apiKeys.id, key.apiKey.id))
      .run();
    assert.ok(await findApiKeyByToken(db, key.token));
    assert.equal(lastUsed()?.getTime(), stale.getTime());
    db.update(schema.apiKeys)
      .set({ lastUsedAt: new Date(recorded.getTime() - 60_000) })
      .where(eq(schema.apiKeys.id, key.apiKey.id))
      .run();
    assert.ok(await findApiKeyByToken(db, key.token));
    assert.ok(lastUsed()!.getTime() >= recorded.getTime());
    assert.equal(await revokeApiKey(db, "acct_bootstrap", key.apiKey.id), true);
    assert.equal(await findApiKeyByToken(db, key.token), null);
    const first = await findOrCreateAccountForIdentity(db, {
      provider: "test",
      subject: "user",
      profile: { email: "test@example.com", piiSubject: "stable" },
    });
    const second = await findOrCreateAccountForIdentity(db, { provider: "test", subject: "user" });
    assert.equal(first.accountId, second.accountId);
    assert.equal(second.email, null);
    const [identity] = await db
      .select()
      .from(schema.identities)
      .where(eq(schema.identities.accountId, first.accountId));
    assert.equal(identity?.piiSubject, "stable");
  } finally {
    client.close();
  }
});

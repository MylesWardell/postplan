import { expect, test } from "vitest";

import { cleanupPlans } from "@postplan/store-dynamodb/cleanup";
import type { DynamoDatabase, Item } from "@postplan/store-dynamodb/dynamo";

test("cleanup resumes both cursors and only records a completed pass after the last object page", async () => {
  let checkpoint: Item | undefined;
  const starts: unknown[] = [];
  const db = {
    tables: { records: "records", plans: "plans" },
    now: () => 1000_000,
    async get() {
      return checkpoint;
    },
    async put(_table: string, item: Item) {
      checkpoint = item;
    },
    async scanPage({ ExclusiveStartKey }: { ExclusiveStartKey?: Item }) {
      starts.push(ExclusiveStartKey);
      return ExclusiveStartKey
        ? { Items: [] }
        : {
            Items: [{ state: "DELETING", deletionStartedAt: 750 }],
            LastEvaluatedKey: { draftId: "private" },
          };
    },
  } as unknown as DynamoDatabase;
  let fail = true;
  const storage = {
    async listObjects(cursor?: string) {
      starts.push(cursor);
      if (cursor && fail) {
        throw new Error("bucket unavailable");
      }
      return { objects: [], cursor: cursor ? undefined : "private" };
    },
    async deleteObject() {
      throw new Error("Unexpected deletion");
    },
    async deletePrefix() {
      throw new Error("Unexpected deletion");
    },
  };
  for (const [planPages, objectPages] of [
    [1, 0],
    [1, 0],
    [0, 1],
  ]) {
    const page = await cleanupPlans(db, storage, 0);
    expect(page).toMatchObject({
      scanComplete: false,
      planPages,
      objectPages,
      lastCompletedAt: null,
      oldestPendingAgeSeconds: 250,
    });
    expect(JSON.stringify(page)).not.toContain("private");
  }
  await expect(cleanupPlans(db, storage)).rejects.toThrow("bucket unavailable");
  fail = false;
  expect(await cleanupPlans(db, storage)).toMatchObject({
    scanComplete: true,
    planPages: 0,
    objectPages: 1,
    lastCompletedAt: 1000,
    oldestPendingAgeSeconds: 250,
  });
  expect(starts).toEqual([undefined, { draftId: "private" }, undefined, "private", "private"]);
  expect(await cleanupPlans(db, storage, 0)).toMatchObject({
    scanComplete: false,
    planPages: 1,
    lastCompletedAt: 1000,
  });
});

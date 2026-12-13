import { BatchGetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { expect, test } from "vitest";

import { DynamoDatabase } from "@postplan/store-dynamodb/dynamo";
import { getDynamoDraftTotals, listDynamoDrafts } from "@postplan/store-dynamodb/dynamo-drafts";

const tables = { plans: "plans", records: "records", identity: "identity", limits: "limits" };
const accountId = "owner";
const context = { requestBaseUrl: "https://plans.example.com" };

test.each([25, 1000, 10000])(
  "consistent dashboard pages over %i stale candidates",
  async (size) => {
    const plans = Array.from({ length: size }, (_, i) => ({
      draftId: String(i).padStart(12, "0"),
      accountId: i === 0 ? "other" : accountId,
      state: i === 1 ? "DELETING" : "ACTIVE",
      expiresAt: i === 2 ? 1000 : null,
      disabledAt: i % 2 ? null : 500,
      versionCount: i + 1,
      updatedAt: Math.floor(i / 100),
      title: i % 37 === 0 ? "Needle" : "Other",
    }));
    const index = plans.map(({ draftId }) => ({ draftId }));
    const split = Math.floor(size / 2);
    let batches = 0;
    let queries = 0;
    const client = {
      async send(command: QueryCommand | BatchGetCommand) {
        if (command instanceof QueryCommand) {
          queries++;
          expect(command.input.IndexName).toBe("by-account");
          // The index lags base updates. Its last entry should sort first.
          return command.input.ExclusiveStartKey
            ? { Items: index.slice(split - 1) }
            : { Items: index.slice(0, split), LastEvaluatedKey: index[split - 1] };
        }
        batches++;
        const request = command.input.RequestItems!.plans!;
        expect(request.ConsistentRead).toBe(true);
        const keys = request.Keys!;
        expect(keys.length).toBeLessThanOrEqual(100);
        const retry = batches === 1 ? keys.slice(-1) : [];
        if (batches === 2) {
          expect(keys).toEqual([index[Math.min(size, 100) - 1]]);
        }
        const rows = keys
          .slice(0, keys.length - retry.length)
          .map(({ draftId }) => plans[Number(draftId)]!)
          .filter((plan) => plan !== plans[3]) // deleted since the index read
          .reverse();
        return { Responses: { plans: rows }, UnprocessedKeys: { plans: { Keys: retry } } };
      },
    };
    const db = new DynamoDatabase(client as unknown as DynamoDBDocumentClient, tables, () => 1000);
    const available = plans.slice(4).reverse();
    expect(await getDynamoDraftTotals(db, accountId)).toEqual({
      drafts: available.length,
      published: available.filter((row) => row.disabledAt === null).length,
      versions: available.reduce((total, row) => total + row.versionCount, 0),
    });
    let calls = 1;
    for (const status of ["all", "disabled", "published"] as const) {
      const q = status === "all" ? undefined : "needle";
      const expected = available.filter(
        (row) =>
          status === "all" ||
          (row.title === "Needle" && !!row.disabledAt === (status === "disabled")),
      );
      let after: { draftId: string; updatedAt: Date } | undefined;
      const limit = status === "all" && size === 10000 ? 501 : 17;
      let offset = 0;
      do {
        const page = await listDynamoDrafts(db, { accountId, context, limit, status, q, after });
        calls++;
        expect(page.drafts.map((draft) => draft.draftId)).toEqual(
          expected.slice(offset, offset + limit).map((draft) => draft.draftId),
        );
        offset += limit;
        expect(page.hasMore).toBe(offset < expected.length);
        after = page.drafts.at(-1);
      } while (offset < expected.length);
    }
    expect(queries).toBe(2 * calls);
    expect(batches).toBe(Math.ceil(size / 100) * calls + 1);
  },
  15000,
);

test("a persistently throttled batch fails instead of returning partial totals", async () => {
  let batches = 0;
  const client = {
    async send(command: QueryCommand | BatchGetCommand) {
      if (command instanceof QueryCommand) {
        return { Items: [{ draftId: "one" }] };
      }
      batches++;
      return { UnprocessedKeys: command.input.RequestItems };
    },
  };
  const db = new DynamoDatabase(client as unknown as DynamoDBDocumentClient, tables);
  await expect(getDynamoDraftTotals(db, accountId)).rejects.toThrow("unprocessed");
  expect(batches).toBe(8);
});

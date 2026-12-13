import { parseArgs } from "node:util";

import { UpdateCommand } from "@aws-sdk/lib-dynamodb";

import { expiryDeadline, parseRetentionDays } from "@postplan/store/retention";

import { createDynamoDatabase } from "./dynamo";
import type { DynamoDatabase, Item } from "./dynamo";

export async function backfillDeadlines(db: DynamoDatabase, apply = false) {
  const days = db.retentionDays();
  const now = db.now();
  const counts = { active: 0, missing: 0, expired: 0, permanent: 0, written: 0 };
  let cursor: Item | undefined;
  do {
    const page = await db.scanPage({
      TableName: db.tables.plans,
      ConsistentRead: true,
      ExclusiveStartKey: cursor,
      Limit: 100,
      FilterExpression: "#state = :active",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":active": "ACTIVE" },
      ProjectionExpression: "draftId, lastUploadedAt, revision, expiresAt",
    });
    for (const row of page.Items ?? []) {
      counts.active++;
      let deadline = row.expiresAt;
      const missing = deadline === undefined;
      if (missing) {
        counts.missing++;
        if (!Number.isSafeInteger(row.lastUploadedAt) || !Number.isSafeInteger(row.revision)) {
          throw new Error("Invalid legacy upload timestamp or revision. Inspect before cutover.");
        }
        // Legacy availability used whole seconds, including the exact cutoff second.
        deadline = expiryDeadline(row.lastUploadedAt * 1000, days);
      }
      if (deadline === null) {
        counts.permanent++;
      } else if (!Number.isSafeInteger(deadline)) {
        throw new Error("Invalid deadline. Inspect before cutover.");
      } else if (deadline <= now) {
        counts.expired++;
      }
      if (!apply || !missing) {
        continue;
      }
      await db.client.send(
        new UpdateCommand({
          TableName: db.tables.plans,
          Key: { draftId: row.draftId },
          UpdateExpression: "SET expiresAt = :deadline, revision = revision + :one",
          ConditionExpression:
            "#state = :active AND revision = :revision AND lastUploadedAt = :uploaded " +
            "AND attribute_not_exists(expiresAt)",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: {
            ":active": "ACTIVE",
            ":revision": row.revision,
            ":uploaded": row.lastUploadedAt,
            ":deadline": deadline,
            ":one": 1,
          },
        }),
      );
      counts.written++;
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return counts;
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { apply: { type: "boolean", default: false } } });
  const days = parseRetentionDays(required("PLAN_RETENTION_DAYS"));
  const db = createDynamoDatabase(
    {
      plans: required("POSTPLAN_PLANS_TABLE"),
      records: required("POSTPLAN_RECORDS_TABLE"),
      identity: required("POSTPLAN_IDENTITY_TABLE"),
      limits: required("POSTPLAN_RATE_LIMITS_TABLE"),
    },
    {
      endpoint: process.env.POSTPLAN_DYNAMODB_ENDPOINT,
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
      retentionDays: () => days,
    },
  );
  try {
    console.log({ table: db.tables.plans, days, apply: values.apply });
    console.log(await backfillDeadlines(db, values.apply));
  } finally {
    db.client.destroy();
  }
}

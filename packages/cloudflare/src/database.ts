import type { Query } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { createDrizzleStore } from "@postplan/store-drizzle";
import * as schema from "@postplan/store-drizzle/schema";
import { parseRetentionDays } from "@postplan/store/retention";

import { assertSqliteDatabase } from "./configuration";
import { limiterName } from "./rate-limit";

export function createDatabase(binding: D1Database) {
  return Object.assign(drizzle(binding, { schema, casing: "snake_case" }), {
    retentionDays: parseRetentionDays(process.env.PLAN_RETENTION_DAYS),
    async atomic(statements: Query[], select?: Query) {
      if (!statements.length) {
        return;
      }
      const pending = select ? [...statements, select] : statements;
      const results = await binding.batch<Record<string, unknown>>(
        pending.map((query) => {
          return binding.prepare(query.sql).bind(...query.params);
        }),
      );
      return select ? results.at(-1)?.results[0] : undefined;
    },
  });
}

export function createCloudflareStore(env: Cloudflare.Env) {
  assertSqliteDatabase(env.POSTPLAN_DATABASE);
  const db = createDatabase(env.POSTPLAN_DB);
  // D1 prepared queries do not own local statement handles. The shared close
  // callback still evicts them from the per-database query cache.
  return createDrizzleStore(db, undefined, async (input) => {
    const name = limiterName(
      env.POSTPLAN_RATE_LIMIT_SECRET,
      input.namespace,
      input.key,
      input.rule,
    );
    return env.RATE_LIMITS.getByName(name).limit(input.rule, input.weight);
  });
}

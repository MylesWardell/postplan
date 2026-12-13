import { Database as SQLite, type SQLQueryBindings } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { Query } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

export function createDatabase(filename = process.env.DATABASE_PATH || "data/postplan.sqlite") {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true });
  }
  const client = new SQLite(filename, { create: true });
  client.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const db = drizzle(client, { schema, casing: "snake_case" });
  return {
    db: Object.assign(db, {
      async atomic(statements: Query[], select?: Query) {
        return client
          .transaction(() => {
            for (const statement of statements) {
              client.query(statement.sql).run(...(statement.params as SQLQueryBindings[]));
            }
            if (select) {
              return (
                client
                  .query<Record<string, unknown>, SQLQueryBindings[]>(select.sql)
                  .get(...(select.params as SQLQueryBindings[])) ?? undefined
              );
            }
            return undefined;
          })
          .immediate();
      },
    }),
    client,
  };
}
export type Database = ReturnType<typeof createDatabase>["db"];

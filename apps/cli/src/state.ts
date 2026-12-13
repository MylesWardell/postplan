import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

import type { ApiConnection } from "./api";
import { CliError } from "./errors";
import { sha256 } from "./metadata";

const directory = path.join(os.homedir(), ".postplan");
const activePath = path.join(directory, "active.json");
const login = "Run postplan auth login --api-url <origin> and paste the key from that server.";
const nonempty = z.string().trim().min(1);
const legacyDrafts = z.object({ files: z.record(z.string(), z.object({ draftId: nonempty })) });

function origin(value: string): string {
  const url = URL.parse(value);
  if (!url || !/^https?:\/\/[^/\\?#@\s]+\/*$/i.test(value) || url.hostname.includes("*")) {
    throw new CliError(
      "Use the application origin, such as https://plans.example.com, without a path or wildcard.",
    );
  }
  return url.origin;
}

export function loginOrigin(override?: string): string {
  const value = override ?? process.env.POSTPLAN_API_URL;
  if (!value) {
    throw new CliError(`Choose the server that issued the key. ${login}`);
  }
  return origin(value);
}

function keyPath(apiUrl: string): string {
  return path.join(directory, "keys", `${sha256(apiUrl)}.json`);
}

export function readAuth(override?: string): ApiConnection {
  const { POSTPLAN_API_KEY: apiKey, POSTPLAN_API_URL: envUrl } = process.env;
  if (apiKey) {
    if (!envUrl || (override !== undefined && origin(override) !== origin(envUrl))) {
      throw new CliError(
        "Pair POSTPLAN_API_KEY with POSTPLAN_API_URL. Any --api-url must match that origin.",
      );
    }
    return { apiUrl: origin(envUrl), apiKey };
  }

  const selected =
    override ?? envUrl ?? readJson(activePath, z.object({ apiUrl: nonempty }))?.apiUrl;
  if (!selected) {
    const legacy = ["credentials.json", "config.json"].some((name) =>
      fs.existsSync(path.join(directory, name)),
    );
    throw new CliError(legacy ? `Legacy credentials have no verified origin. ${login}` : login);
  }
  const apiUrl = origin(selected);
  const saved = readJson(
    keyPath(apiUrl),
    z.object({ apiUrl: z.literal(apiUrl), apiKey: nonempty }),
  );
  if (!saved) {
    throw new CliError(`Missing API key for ${apiUrl}. ${login}`);
  }
  return saved;
}

export function saveCredentials(connection: ApiConnection): void {
  writeJson(keyPath(connection.apiUrl), connection);
  writeJson(activePath, { apiUrl: connection.apiUrl });
}

// Each binding has its own file. Concurrent uploads never rewrite a shared index.
export function draftBinding(apiUrl: string, accountId: string, file: string) {
  const key = sha256(JSON.stringify([apiUrl, accountId, file]));
  const target = path.join(directory, "bindings", `${key}.json`);
  const schema = z.object({
    apiUrl: z.literal(apiUrl),
    accountId: z.literal(accountId),
    file: z.literal(file),
    draftId: nonempty,
  });

  return {
    find(): string | undefined {
      const saved = readJson(target, schema);
      if (saved) {
        return saved.draftId;
      }
      if (readJson(path.join(directory, "drafts.json"), legacyDrafts)?.files[file]) {
        throw new CliError(
          "Legacy draft has no verified account or origin. Check postplan list, then choose --draft <id> or --new.",
        );
      }
      return undefined;
    },
    save(draftId: string): void {
      writeJson(target, { apiUrl, accountId, file, draftId });
    },
  };
}

function readJson<T>(file: string, schema: z.ZodType<T>): T | undefined {
  try {
    return schema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new CliError(
      `Cannot read Postplan state at ${file}. Check permissions or restore the file from backup.`,
    );
  }
}

function writeJson(file: string, value: unknown): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(temp, file);
  } catch {
    fs.rmSync(temp, { force: true });
    throw new CliError(`Could not save Postplan state at ${file}.`);
  }
}

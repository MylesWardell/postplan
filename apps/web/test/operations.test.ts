import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, vi } from "vitest";

import { config } from "#config";
import { createDrizzleStore } from "@postplan/store-drizzle";
import { createDatabase } from "@postplan/store-drizzle/client";
import { migrateDatabase } from "@postplan/store-drizzle/migrate";

import { checkDocument } from "../src/operations/check";
import { createServerOptions } from "./start-server";

const digest = (body: string) => createHash("sha256").update(body).digest("hex");

async function backup(filename: string) {
  const { db, client } = createDatabase(":memory:");
  const { store, close } = createDrizzleStore(db, () => client.close());
  const objects = new Map<string, string>();
  try {
    migrateDatabase(db);
    await store.initialize({ bootstrapKey: "restore-fixture" });
    const context = {
      apiKey: await store.accounts.findApiKey({ token: "restore-fixture" }),
      requestBaseUrl: "https://example.invalid",
      sourceIp: null,
      userAgent: null,
      requestId: null,
      maxHtmlBytes: 32768,
      async putHtml(key: string, html: string) {
        objects.set(key, html);
      },
    };
    async function upload(title: string, draftId?: string) {
      const html = `<!doctype html><title>${title}</title><p>Résumé</p>`;
      const result = await store.drafts.upload({ context, input: { html, draftId } });
      if (!result.ok) {
        throw new Error("Fixture upload failed");
      }
      return { id: result.draftId, hash: digest(html) };
    }
    const live = await upload("First");
    const latest = await upload("Second", live.id);
    const disabled = await upload("Disabled");
    const deleted = await upload("Deleted");
    const accountId = "acct_bootstrap";
    await store.drafts.update({
      accountId,
      draftId: disabled.id,
      values: { disabledAt: new Date() },
    });
    await store.drafts.update({
      accountId,
      draftId: deleted.id,
      values: { deletedAt: new Date() },
    });
    // All writers quiescent. Snapshot the two stores as one recovery point.
    client.query("VACUUM INTO ?").run(filename);
    return { live, latest, disabled, deleted, objects: new Map(objects) };
  } finally {
    close();
  }
}

test("isolated restore verifies hashes, reader visibility and a missing object", async () => {
  const directory = await mkdtemp(join(tmpdir(), "postplan-restore-"));
  const filename = join(directory, "restored.sqlite");
  let server: ReturnType<typeof Bun.serve> | undefined;
  let close: (() => void) | undefined;
  try {
    const { live, latest, disabled, deleted, objects } = await backup(filename);
    const { db, client } = createDatabase(filename);
    const restored = createDrizzleStore(db, () => client.close());
    close = restored.close;
    const rows = client
      .query<{ object_key: string; content_hash: string }, []>(
        "SELECT object_key, content_hash FROM draft_versions",
      )
      .all();
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(digest(objects.get(row.object_key)!)).toBe(row.content_hash);
    }
    const options = createServerOptions({
      store: restored.store,
      async putHtml() {
        throw new Error("Unexpected write");
      },
      async getHtml(key) {
        const body = objects.get(key);
        if (!body) {
          throw new Error("Missing private-object-key");
        }
        return body;
      },
    });
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...options });
    const logs = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const requestId = crypto.randomUUID();
    const response = await fetch(
      server.url.origin + "/api/drafts/private-marker?query=private-marker",
      {
        headers: {
          "x-request-id": "private-marker",
          [config.requestIdHeader]: requestId,
          authorization: "Bearer private-marker",
        },
      },
    );
    expect(response.headers.get("x-request-id")).toBe(requestId);
    const original = { ...config };
    try {
      config.apiGateway = true;
      config.requestIdHeader = "x-proxy-request-id";
      config.publicBaseUrl = "https://plans.example.com";
      for (const id of ["gateway-id", undefined]) {
        const gateway = await fetch(server.url.origin + "/api/me", {
          headers: {
            "x-proxy-request-id": "private-marker",
            "x-amzn-request-context": JSON.stringify({
              domainName: "plans.example.com",
              requestId: id,
              http: { sourceIp: "192.0.2.1" },
            }),
          },
        });
        expect(gateway.headers.get("x-request-id")).toBe(id ?? null);
      }
    } finally {
      Object.assign(config, original);
    }
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"requestId":"gateway-id"'));
    const sample = JSON.stringify(logs.map((log) => log.mock.calls));
    expect(sample).toContain(requestId);
    expect(sample).toContain("/api/drafts/:id");
    expect(sample).not.toContain("private-marker");
    vi.restoreAllMocks();
    const base = server.url.origin + "/d/";
    const pinned = base + live.id + "/v/1";
    await checkDocument(pinned, live.hash);
    await expect(checkDocument(pinned, latest.hash)).rejects.toThrow("hash mismatch");
    expect(digest(await (await fetch(base + live.id)).text())).toBe(latest.hash);
    for (const hidden of [deleted, disabled]) {
      for (const suffix of ["", "/v/1", "/v/1/raw"]) {
        expect((await fetch(base + hidden.id + suffix)).status).toBe(404);
      }
    }
    objects.clear();
    expect((await fetch(pinned, { method: "HEAD" })).status).toBe(200);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(checkDocument(pinned, live.hash)).rejects.toThrow("Unexpected document response");
    expect(JSON.stringify(errors.mock.calls)).not.toContain("private-object-key");
  } finally {
    vi.restoreAllMocks();
    await server?.stop(true);
    close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the check refuses credentials, queries and unpinned URLs before sending, and never follows redirects", async () => {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(request.method + " " + new URL(request.url).pathname);
      return Response.redirect(new URL("/other", request.url));
    },
  });
  try {
    const pinned = server.url.origin + "/d/abcdefghijkl/v/1";
    for (const url of [
      pinned + "?key=x",
      pinned.replace("//", "//private@"),
      server.url.origin + "/healthz",
    ]) {
      await expect(checkDocument(url, digest("test"))).rejects.toThrow("Invalid");
    }
    await expect(checkDocument(pinned, digest("test"))).rejects.toThrow();
    expect(seen).toEqual(["GET /d/abcdefghijkl/v/1"]);
  } finally {
    await server.stop(true);
  }
});

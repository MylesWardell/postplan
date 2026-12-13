import {
  evictDurableObject,
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";

import applicationSchema from "../deploy/schema.sql?raw";
import { applicationStorage } from "../src/application-storage";
import { cleanup } from "../src/cleanup";
import { fixtureMigrations } from "../src/fixture-migrations";
import { cloudflareGateway } from "../src/gateway";
import { r2Storage } from "../src/r2";
import { limiterName, validateRule } from "../src/rate-limit";
import { handleCloudflareRequest } from "../src/request-pipeline";

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

test("gateway preserves body/origin and removes forged proxy metadata", async () => {
  const result = cloudflareGateway(
    new Request("https://plans.example.com/api?q=1", {
      method: "POST",
      body: "payload",
      headers: {
        "cf-connecting-ip": "2001:db8::1",
        "cf-ray": "edge-id",
        "x-real-ip": "forged",
        "x-forwarded-for": "forged",
        "x-amzn-request-context": "forged",
        "x-request-id": "forged",
      },
    }),
    { publicBaseUrl: "https://*.plans.example.com", requestIdHeader: "x-request-id" },
  );
  expect(result.peerIp).toBe("2001:db8::1");
  expect(result.request.url).toBe("https://plans.example.com/api?q=1");
  expect(await result.request.text()).toBe("payload");
  expect(result.request.headers.get("x-amzn-request-context")).toBeNull();
  expect(result.request.headers.get("x-real-ip")).toBeNull();
  expect(result.request.headers.get("x-request-id")).toBe("edge-id");
});

test("gateway rejects foreign hosts, nested draft names, plaintext and invalid IPs", () => {
  const options = { publicBaseUrl: "https://*.plans.example.com", requestIdHeader: "x-request-id" };
  for (const url of [
    "https://evil.example/",
    "https://plans.example.com.evil.example/",
    "https://api.plans.example.com/",
    "http://plans.example.com/",
    "https://plans.example.com:444/",
  ]) {
    expect(() => cloudflareGateway(new Request(url), options)).toThrow();
  }
  expect(() =>
    cloudflareGateway(
      new Request("https://plans.example.com/", { headers: { "cf-connecting-ip": "forged" } }),
      options,
    ),
  ).toThrow();
  expect(
    cloudflareGateway(new Request("https://abcdefghijkl.plans.example.com/api"), options).draftHost,
  ).toBe(true);
});

test("Cloudflare logs only failures with bounded metadata, not credentials", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const response = await handleCloudflareRequest(
    new Request("http://foreign.example/private?code=secret", {
      headers: { authorization: "Bearer secret", "x-request-id": "secret" },
    }),
    env,
    async () => new Response("unused"),
  );
  expect(response.status).toBe(400);
  expect(warning).toHaveBeenCalledOnce();
  const record = JSON.parse(String(warning.mock.calls[0]![0]));
  expect(record).toEqual({
    event: "request_failure",
    method: "GET",
    route: "/unknown",
    status: 400,
  });
  expect(warning.mock.calls[0]![0]).not.toContain("secret");

  const blocked = await handleCloudflareRequest(
    new Request("http://localhost:5173/d/secret/v/123/raw?query=secret", {
      headers: { "cf-connecting-ip": "192.0.2.1", "cf-ray": "0123456789abcdef-SYD" },
    }),
    env,
    async () => new Response("unused"),
  );
  expect(blocked.status).toBe(503);
  expect(JSON.parse(String(error.mock.calls[0]![0]))).toEqual({
    event: "request_failure",
    method: "GET",
    route: "/d/:id/v/:id/raw",
    status: 503,
    requestId: "0123456789abcdef-SYD",
  });
  error.mockClear();

  const serverFailure = await handleCloudflareRequest(
    new Request("http://localhost:5173/healthz"),
    env,
    async () => new Response("failed", { status: 503 }),
  );
  expect(serverFailure.status).toBe(503);
  expect(error).toHaveBeenCalledOnce();

  const success = await handleCloudflareRequest(
    new Request("http://localhost:5173/healthz"),
    env,
    async () => new Response("ok"),
  );
  expect(success.status).toBe(200);
  expect(warning).toHaveBeenCalledOnce();
  expect(error).toHaveBeenCalledOnce();
});

test("D1 rolls back failed batches; zero-row predicates do not abort later statements", async () => {
  const db = env.POSTPLAN_DB;
  await db.exec("CREATE TABLE probe (id TEXT PRIMARY KEY, used INTEGER NOT NULL CHECK(used >= 0))");
  await expect(
    db.batch([
      db.prepare("INSERT INTO probe VALUES ('a', 1)"),
      db.prepare("INSERT INTO probe VALUES ('b', -1)"),
    ]),
  ).rejects.toThrow();
  expect(await db.prepare("SELECT count(*) AS n FROM probe").first("n")).toBe(0);
  await db.batch([
    db.prepare("UPDATE probe SET used=2 WHERE id='absent'"),
    db.prepare("INSERT INTO probe VALUES ('a', 1)"),
  ]);
  expect(await db.prepare("SELECT used FROM probe WHERE id='a'").first("used")).toBe(1);
});

test("guard recovery and reinitialization never refund the last document read", async () => {
  const db = env.POSTPLAN_DB;
  const initialize = () =>
    db.batch(
      applicationSchema
        .split(";")
        .filter((sql) => sql.trim())
        .map((sql) => db.prepare(sql)),
    );
  await db.batch(fixtureMigrations.map((sql) => db.prepare(sql)));
  await initialize();
  const storage = applicationStorage(db, env.HTML_BUCKET);
  await storage.putHtml("fixture", "test");
  await db.exec("UPDATE application_budget SET reads=249999; INSERT INTO usage_guard VALUES (1,1)");
  await initialize();
  await expect(storage.getHtml("fixture")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await db.exec("UPDATE usage_guard SET killed=0 WHERE id=1");
  expect(await new Response(await storage.getHtml("fixture")).text()).toBe("test");
  await initialize();
  await expect(storage.getHtml("fixture")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(await db.prepare("SELECT reads,writes,bytes FROM application_budget").first()).toEqual({
    reads: 250000,
    writes: 1,
    bytes: 4,
  });
});

test("scheduled cleanup surfaces missing schema and resumes after initialization", async () => {
  await env.POSTPLAN_DB.exec("CREATE TABLE usage_guard (id INTEGER PRIMARY KEY, killed INTEGER)");
  await expect(cleanup(env)).rejects.toThrow();
  await env.POSTPLAN_DB.batch(fixtureMigrations.map((sql) => env.POSTPLAN_DB.prepare(sql)));
  await cleanup(env);
});

test("D1 conditional capacity reservation never exceeds the budget under concurrency", async () => {
  const db = env.POSTPLAN_DB;
  await db.exec(
    "CREATE TABLE budget (id INTEGER PRIMARY KEY, used INTEGER NOT NULL); INSERT INTO budget VALUES (1, 0)",
  );
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      db.prepare("UPDATE budget SET used=used+1 WHERE id=1 AND used<5 RETURNING used").all(),
    ),
  );
  expect(results.filter((result) => result.results.length > 0)).toHaveLength(5);
  expect(await db.prepare("SELECT used FROM budget").first("used")).toBe(5);
});

test("R2 round-trips bounded unicode HTML and removes it", async () => {
  const storage = r2Storage(env.HTML_BUCKET);
  const html = "<!doctype html><html><title>Plan</title><body>Résumé — 世界 🌏</body></html>";
  await storage.putHtml("experiment.html", html);
  const body = await storage.getHtml("experiment.html");
  expect(body).toBeInstanceOf(ReadableStream);
  expect(await new Response(body).text()).toBe(html);
  expect((await env.HTML_BUCKET.head("experiment.html"))?.httpMetadata?.cacheControl).toBe(
    "no-store",
  );
  await env.HTML_BUCKET.delete("experiment.html");
  await expect(storage.getHtml("experiment.html")).rejects.toThrow("not found");
});

test("limiter subjects are private, independent and share atomic counters", async () => {
  const rule = { window: 60_000, maxRequests: 3 };
  const name = limiterName("secret", "upload", "192.0.2.1", rule);
  expect(name).not.toContain("192.0.2.1");
  expect(name).not.toBe(limiterName("secret", "key-mint", "192.0.2.1", rule));
  const first = env.RATE_LIMITS.getByName(name);
  const results = await Promise.all(
    Array.from({ length: 10 }, () => env.RATE_LIMITS.getByName(name).limit(rule)),
  );
  expect(results.filter((result) => result.success)).toHaveLength(3);
  expect((await first.limit(rule)).remaining).toBe(0);
  expect((await env.RATE_LIMITS.getByName("other").limit(rule, 3)).success).toBe(true);
  expect((await first.limit(rule, 4)).success).toBe(false);
  expect(() => validateRule(rule, 0)).toThrow();
  await evictDurableObject(first);
  expect((await env.RATE_LIMITS.getByName(name).limit(rule)).success).toBe(false);
});

test("an early alarm preserves the active counter and an expired alarm deletes state", async () => {
  const stub = env.RATE_LIMITS.getByName("alarm");
  const rule = { window: 60_000, maxRequests: 1 };
  await stub.limit(rule);
  await runDurableObjectAlarm(stub);
  expect((await stub.limit(rule)).success).toBe(false);
  await runInDurableObject(stub, (_object, state) => {
    state.storage.sql.exec("UPDATE counter SET reset=0");
  });
  await runDurableObjectAlarm(stub);
  expect((await stub.limit(rule)).success).toBe(true);
});

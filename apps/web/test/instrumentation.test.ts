import assert from "node:assert/strict";

import { SpanStatusCode, trace } from "@opentelemetry/api";
import { afterAll, test, vi } from "vitest";

// Inspect the actual export, including spans created by nested instrumentation.
const batches: string[] = [];
const collector = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    batches.push(await request.text());
    return Response.json({}, { headers: { Connection: "close" } });
  },
});
vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", collector.url.href);
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "test");
const { routeTemplate, shutdownInstrumentation, traceRequest } =
  await import("../src/instrumentation");
afterAll(async () => {
  try {
    await shutdownInstrumentation();
  } finally {
    vi.unstubAllEnvs();
    await collector.stop(true);
  }
});

test("span routes collapse caller-chosen identifiers", () => {
  assert.equal(routeTemplate("/"), "/");
  assert.equal(routeTemplate("/healthz"), "/healthz");
  assert.equal(routeTemplate("/api/uploads"), "/api/uploads");
  assert.equal(routeTemplate("/api/drafts/totals"), "/api/drafts/totals");
  assert.equal(routeTemplate("/api/drafts/my-plan/disable"), "/api/drafts/:id/disable");
  assert.equal(routeTemplate("/api/api-keys/secret/revoke"), "/api/api-keys/:id/revoke");
  assert.equal(routeTemplate("/invalid/private%40example.test"), "/unknown");
  assert.equal(routeTemplate("/api/drafts/secret/unrecognized"), "/unknown");
  assert.equal(routeTemplate("/d/kms-migration-plan/raw"), "/d/:id/raw");
  assert.equal(routeTemplate("/d/abc/v/12/raw"), "/d/:id/v/:id/raw");
  assert.equal(routeTemplate("/v/3/raw"), "/v/:id/raw");
  assert.equal(routeTemplate("/dashboard/drafts/my-plan/disable"), "/dashboard/drafts/:id/disable");
  assert.equal(
    routeTemplate("/dashboard/drafts/my-plan/document-title"),
    "/dashboard/drafts/:id/document-title",
  );
  assert.equal(
    routeTemplate("/cli/auth/keys/0b6c1f4e-8f0e-4d7e-9a43-7e2f3b1c9d10/revoke"),
    "/cli/auth/keys/:id/revoke",
  );
});

test("OTLP exports route and status without request data or exception details", async () => {
  const url = "https://sensitive.example/d/sensitive?query=sensitive";
  await traceRequest(
    new Request(url, {
      headers: { authorization: "Bearer sensitive", tracestate: "test=sensitive" },
    }),
    () => {
      const child = trace.getTracer("@orpc/opentelemetry").startSpan("GET /sensitive");
      child.setAttribute("url.path", url);
      child.recordException(new Error("sensitive"));
      child.setStatus({ code: SpanStatusCode.ERROR, message: "sensitive" });
      child.end();
      return new Response("sensitive", { status: 503 });
    },
  );
  await assert.rejects(
    traceRequest(new Request(url), () => {
      throw new Error("sensitive");
    }),
  );
  const exported = batches.join("");
  assert.match(exported, /GET \/d\/:id/);
  assert.match(exported, /http.response.status_code/);
  assert.match(exported, /@orpc\/opentelemetry/);
  assert.doesNotMatch(exported, /sensitive|url\.path|server\.address|exception\.stacktrace/);
});

test("request spans continue an incoming W3C trace", async () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  let active: string | undefined;
  const response = await traceRequest(
    new Request("https://plans.example.com/healthz", {
      headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    }),
    () => {
      active = trace.getActiveSpan()?.spanContext().traceId;
      return new Response("ok");
    },
  );
  assert.equal(response.status, 200);
  assert.equal(active, traceId);
});

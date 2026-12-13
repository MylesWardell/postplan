import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

import { onTestFinished, test } from "vitest";

const cli = fileURLToPath(new URL("../bin/postplan.js", import.meta.url));

function workspace() {
  const home = fs.mkdtempSync(join(tmpdir(), "postplan-cli-"));
  const file = join(home, "draft.html");
  fs.writeFileSync(file, "<!doctype html><title>Draft</title>");
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));

  function run(args: string[], env: NodeJS.ProcessEnv = {}, input?: string) {
    const result = promisify(execFile)(process.execPath, [cli, ...args], {
      cwd: home,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        POSTPLAN_API_KEY: "",
        POSTPLAN_API_URL: undefined,
        ...env,
      },
    });
    result.child.stdin?.end(input);
    return result;
  }
  return { run, file, home, state: join(home, ".postplan") };
}

async function failure(result: Promise<unknown>, message: RegExp) {
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof Error && "stderr" in error && "code" in error);
    assert.equal(error.code, 1);
    assert.match(String(error.stderr), message);
    return true;
  });
}

interface Upload {
  draftId?: string;
  filename: string;
  html: string;
}

function respond(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function receipt(id: string) {
  return {
    ok: true,
    draftId: id,
    versionId: "revision",
    versionNumber: 2,
    title: "Draft",
    requestId: null,
    publicUrl: `https://${id}.example.com`,
    rawUrl: `https://example.com/d/${id}/raw`,
    warnings: [],
  };
}

async function deployment(
  handler?: (req: IncomingMessage, res: ServerResponse, upload: Upload) => void,
) {
  const requests: string[] = [];
  const uploads: Upload[] = [];
  const server = createServer(async (req, res) => {
    const key = req.headers.authorization?.slice("Bearer ".length);
    requests.push(`${req.url} ${key}`);
    if (req.url === "/api/me") {
      respond(res, { accountId: key, accountName: "Owner", apiKeyId: "id", apiKeyName: "key" });
    } else if (req.url?.startsWith("/api/drafts")) {
      respond(res, {
        ok: true,
        drafts: [
          { ...receipt("disabled-id"), disabled: true, latestVersionNumber: 2, versionCount: 2 },
        ],
        nextCursor: null,
      });
    } else if (req.url === "/api/uploads") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      const upload = JSON.parse(
        (req.headers["content-encoding"] === "gzip" ? gunzipSync(data) : data).toString(),
      ) as Upload;
      uploads.push(upload);
      if (handler) {
        handler(req, res, upload);
      } else {
        respond(
          res,
          receipt(upload.draftId ?? `draft${uploads.length}`),
          upload.draftId ? 200 : 201,
        );
      }
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    requests,
    uploads,
    env: { POSTPLAN_API_URL: origin, POSTPLAN_API_KEY: "test-key" },
  };
}

test("compiled CLI resolves package version and exposes commands", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  assert.equal(
    execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim(),
    pkg.version,
  );
  const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.match(help, /upload/);
  assert.match(help, /auth/);
  assert.match(help, /list/);
});

test("CLI displays the oRPC error message and upload validation details", async () => {
  const { file, run } = workspace();
  fs.writeFileSync(file, "<form>" + "x".repeat(2000) + "</form>");
  let encoding: string | undefined;
  const server = await deployment((req, res) => {
    encoding = req.headers["content-encoding"];
    respond(
      res,
      {
        defined: true,
        code: "UNPROCESSABLE_CONTENT",
        message: "HTML validation failed.",
        data: { ok: false, errors: ["Forms are not allowed."], warnings: [] },
      },
      422,
    );
  });
  await failure(
    run(["upload", file, "--new"], server.env),
    /HTML validation failed\.\s+- Forms are not allowed\./,
  );
  assert.equal(encoding, "gzip");
});

test("missing, mismatched and legacy credentials stop before any HTTP request", async () => {
  const { file, run, state } = workspace();
  const a = await deployment();
  const b = await deployment();
  await failure(run(["upload", file, "--api-url", a.origin]), /Missing API key.*auth login/);
  await failure(run(["auth", "set", "secret"]), /Choose the server/);
  await failure(
    run(["list", "--api-url", a.origin], { POSTPLAN_API_KEY: "secret" }),
    /Pair POSTPLAN_API_KEY/,
  );
  await failure(run(["list", "--api-url", b.origin], a.env), /must match/);
  await failure(run(["list", "--api-url", "https://*.example.com"]), /without a path or wildcard/);
  fs.mkdirSync(state);
  const legacy = join(state, "credentials.json");
  fs.writeFileSync(legacy, '{"apiKey":"old"}');
  fs.writeFileSync(join(state, "config.json"), JSON.stringify({ apiUrl: a.origin }));
  await failure(run(["upload", file]), /Legacy credentials/);
  await run(["auth", "set", "first", "--api-url", a.origin]);
  await failure(run(["upload", file, "--api-url", b.origin]), /Missing API key/);
  assert.equal(fs.readFileSync(legacy, "utf8"), '{"apiKey":"old"}');
  assert.deepEqual(a.requests, []);
  assert.deepEqual(b.requests, []);
});

test("login saves the effective origin and selects only the matching key", async () => {
  const { run } = workspace();
  const a = await deployment();
  const b = await deployment();
  const login = await run(["auth", "login"], { POSTPLAN_API_URL: a.origin + "/" }, "first-token\n");
  assert.ok(login.stdout.includes(a.origin + "/cli/auth"));
  assert.doesNotMatch(login.stdout, /first-token/);
  assert.ok((await run(["whoami"])).stdout.includes(a.origin));
  await run(["auth", "login", "--api-url", b.origin], {}, "second-token\n");
  await run(["whoami"]);
  await run(["whoami", "--api-url", a.origin]);
  assert.deepEqual(a.requests, Array(3).fill("/api/me first-token"));
  assert.deepEqual(b.requests, Array(2).fill("/api/me second-token"));
});

test("bindings isolate origin, account and path and keep explicit --new distinct", async () => {
  const { run, file } = workspace();
  const a = await deployment();
  const b = await deployment();
  const first = await run(["upload", file], a.env);
  assert.match(first.stdout, /^URL: https:\/\/draft1.example.com/m);
  assert.match(first.stdout, /Version URL: https:\/\/example.com\/d\/draft1\/v\/2\/raw/);
  await run(["upload", file], b.env);
  await run(["upload", file], { ...a.env, POSTPLAN_API_KEY: "other-account" });
  await run(["upload", file], a.env);
  await run(["upload", file, "--new"], a.env);
  assert.deepEqual(
    a.uploads.map((item) => item.draftId),
    [undefined, undefined, "draft1", undefined],
  );
  assert.deepEqual(
    b.uploads.map((item) => item.draftId),
    [undefined],
  );
});

test("legacy mappings require explicit selection once and malformed state stops uploads", async () => {
  const { run, file, state } = workspace();
  const server = await deployment();
  fs.mkdirSync(state);
  const legacy = join(state, "drafts.json");
  fs.writeFileSync(legacy, "{");
  await failure(run(["upload", file], server.env), /Cannot read Postplan state/);
  const original = JSON.stringify({ files: { [file]: { draftId: "old" } } });
  fs.writeFileSync(legacy, original);
  await failure(run(["upload", file], server.env), /Legacy draft.*--draft.*--new/);
  await run(["upload", file, "--draft", "chosen"], server.env);
  await run(["upload", file], server.env);
  assert.equal(fs.readFileSync(legacy, "utf8"), original);
  const bindings = join(state, "bindings");
  fs.writeFileSync(join(bindings, fs.readdirSync(bindings)[0]!), "{}");
  await failure(run(["upload", file], server.env), /Cannot read Postplan state/);
  assert.deepEqual(
    server.uploads.map((item) => item.draftId),
    ["chosen", "chosen"],
  );
});

test("concurrent saves retain both files and leave no temporary bindings", async () => {
  const { run, file, home, state } = workspace();
  const second = join(home, "other.html");
  fs.copyFileSync(file, second);
  const server = await deployment((_req, res, upload) => respond(res, receipt(upload.filename)));
  for (let round = 0; round < 2; round++) {
    await Promise.all([file, second].map((target) => run(["upload", target], server.env)));
  }
  assert.equal(fs.readdirSync(join(state, "bindings")).length, 2);
  assert.deepEqual(
    new Set(server.uploads.slice(2).map((item) => item.draftId)),
    new Set(["draft.html", "other.html"]),
  );
});

test("disabled receipt survives failed local save, includes expiry and omits public links", async () => {
  const { run, file, state } = workspace();
  const server = await deployment((_req, res) => {
    fs.mkdirSync(state);
    fs.writeFileSync(join(state, "bindings"), "block writes");
    respond(res, {
      ...receipt("committed"),
      disabled: true,
      expiresAt: 1893456000000,
      warnings: ["Public access is disabled.", "Other warning"],
    });
  });
  await assert.rejects(run(["upload", file], server.env), (error: unknown) => {
    assert.ok(error instanceof Error && "stdout" in error && "stderr" in error);
    assert.match(
      String(error.stdout),
      /Saved v2\. Public access is disabled\.\s+Draft ID: committed\s+Expires: 2030-01-01/,
    );
    assert.doesNotMatch(String(error.stdout), /https:/);
    assert.match(String(error.stderr), /Other warning/);
    assert.match(String(error.stderr), /Upload succeeded.*--draft committed/);
    return true;
  });
  assert.equal(server.uploads.length, 1);
});

test("warning-only receipts and list show the disabled draft ID without public links", async () => {
  const { run, file } = workspace();
  const server = await deployment((_req, res) => {
    respond(res, { ...receipt("disabled-id"), warnings: ["Public access is disabled."] });
  });
  for (const command of [["upload", file], ["list"]]) {
    const { stdout } = await run(command, server.env);
    assert.match(stdout, /Draft ID: disabled-id/);
    assert.match(stdout, /disabled/);
    assert.doesNotMatch(stdout, /https:/);
  }
});

test("redirects never forward a document and uncertain uploads are never retried", async () => {
  const { run, file } = workspace();
  const target = await deployment();
  const source = await deployment((_req, res) => {
    res.writeHead(307, { location: target.origin + "/api/uploads" }).end();
  });
  const dropped = await deployment((_req, res) => res.destroy());
  const malformed = await deployment((_req, res) => respond(res, { ok: true }));
  for (const server of [source, dropped, malformed]) {
    await failure(run(["upload", file], server.env), /outcome unknown.*postplan list.*--draft/);
    assert.equal(server.uploads.length, 1);
  }
  assert.deepEqual(target.requests, []);
});

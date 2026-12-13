import { createHash } from "node:crypto";

/** One unauthenticated, pinned GET. Never follow redirects or return response data. */
export async function checkDocument(target: string, expectedHash: string): Promise<void> {
  const url = URL.parse(target);
  const path = url?.pathname.match(/^(?:\/d\/([a-z0-9]{12}))?\/v\/([1-9]\d*)(?:\/raw)?$/);
  const id = path?.[1] ?? url?.hostname.split(".")[0];
  if (
    !url ||
    !path ||
    !id ||
    !/^[a-z0-9]{12}$/.test(id) ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[a-f0-9]{64}$/.test(expectedHash)
  ) {
    throw new Error("Invalid pinned check URL or SHA-256");
  }
  const response = await fetch(url, {
    method: "GET",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (
    response.status !== 200 ||
    !response.body ||
    response.headers.get("x-postplan-draft-id") !== id ||
    response.headers.get("x-postplan-draft-version") !== path[2] ||
    !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? "")
  ) {
    await response.body?.cancel();
    throw new Error("Unexpected document response");
  }
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 512 * 1024) {
      throw new Error("Check fixture exceeds 512 KiB");
    }
    hash.update(chunk);
  }
  if (hash.digest("hex") !== expectedHash) {
    throw new Error("Document hash mismatch");
  }
}

if (import.meta.main) {
  const { POSTPLAN_CHECK_URL, POSTPLAN_CHECK_SHA256 } = process.env;
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== "--get" ||
    !POSTPLAN_CHECK_URL ||
    !POSTPLAN_CHECK_SHA256
  ) {
    console.error("Set POSTPLAN_CHECK_URL and POSTPLAN_CHECK_SHA256, then pass --get.");
    process.exitCode = 2;
  } else {
    try {
      await checkDocument(POSTPLAN_CHECK_URL, POSTPLAN_CHECK_SHA256);
      console.log("Document GET and hash verified.");
    } catch {
      // Fetch errors may include a private URL.
      console.error("Document GET or hash verification failed.");
      process.exitCode = 1;
    }
  }
}

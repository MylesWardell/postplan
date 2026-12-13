// Return only known route templates. Arbitrary paths (including 404s) can contain secrets.
const fixed = new Set([
  "/",
  "/healthz",
  "/auth/sign-in",
  "/auth/callback",
  "/auth/sign-out",
  "/api",
  "/api/spec.json",
  "/api/me",
  "/api/uploads",
  "/api/drafts",
  "/api/drafts/totals",
  "/api/api-keys",
  "/dashboard",
  "/cli/auth",
  "/cli/auth/keys",
  "/raw",
]);

export function routeTemplate(pathname: string): string {
  const path = pathname.replace(/\/$/, "") || "/";
  if (fixed.has(path)) {
    return path;
  }
  if (path.startsWith("/assets/")) {
    return "/assets/*";
  }
  if (/^\/(?:api\/api-keys|cli\/auth\/keys)\/[^/]+\/revoke$/.test(path)) {
    return path.startsWith("/api/") ? "/api/api-keys/:id/revoke" : "/cli/auth/keys/:id/revoke";
  }
  const draft =
    /^\/(api|dashboard)\/drafts\/[^/]+(\/(?:disable|enable|update|delete|document-title))?$/.exec(
      path,
    );
  if (draft) {
    return `/${draft[1]}/drafts/:id${draft[2] ?? ""}`;
  }
  const link = /^(\/d\/[^/]+)?(\/v\/[^/]+)?(\/raw)?$/.exec(path);
  if (link) {
    return `${link[1] ? "/d/:id" : ""}${link[2] ? "/v/:id" : ""}${link[3] ?? ""}`;
  }
  return "/unknown";
}

export function requestMethod(method: string): string {
  return /^(GET|HEAD|POST|OPTIONS|PATCH|PUT|DELETE)$/.test(method) ? method : "_OTHER";
}

export function correlationId(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^(?:[0-9a-f]{16}(?:-[A-Z]{3})?|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(value)
    ? value
    : undefined;
}

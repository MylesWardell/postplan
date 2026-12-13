import { z } from "zod";

// Accept a single ListObjectsV2 response. Keep the original page until the SQL
// has run successfully, then resume the listing with its continuation token.
const page = z.object({
  IsTruncated: z.boolean(),
  NextContinuationToken: z.string().min(1).optional(),
  Contents: z
    .array(
      z.object({
        Key: z
          .string()
          .startsWith("drafts/")
          .max(1024)
          .refine((key) => !key.includes("\0")),
        LastModified: z.string().datetime({ offset: true }),
      }),
    )
    .max(50)
    .default([]),
});

export function inventory(input: unknown) {
  const { Contents, IsTruncated, NextContinuationToken } = page.parse(input);
  if (IsTruncated && !NextContinuationToken) {
    throw new Error("Truncated page without cursor");
  }
  const rows = Contents.map(
    ({ Key, LastModified }) =>
      `(cast(X'${Buffer.from(Key).toString("hex")}' as text),${Date.parse(LastModified)})`,
  );
  // Use the metadata database's clock for both the grace period and lease.
  const query = rows.length
    ? `WITH objects(object_key, modified) AS (VALUES ${rows.join(",")})
    SELECT o.object_key, o.modified, p.lease_until
    FROM objects o LEFT JOIN pending_uploads p ON o.object_key = p.object_key
    WHERE o.modified <= unixepoch() * 1000 - 86400000
    AND coalesce(p.lease_until, 0) <= unixepoch() * 1000
    AND NOT EXISTS (SELECT 1 FROM draft_versions v WHERE v.object_key = o.object_key);`
    : "SELECT NULL AS object_key WHERE 0;";
  if (query.length > 95_000) {
    throw new Error("Inventory page too large. Repeat with a smaller page limit.");
  }
  return { query, cursor: IsTruncated ? NextContinuationToken : null };
}

if (import.meta.main) {
  const { query, cursor } = inventory(JSON.parse(await Bun.stdin.text()));
  console.log(query);
  console.error(JSON.stringify({ cursor }));
}

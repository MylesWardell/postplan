import { parseRetentionDays } from "@postplan/store/retention";

// Emit SQL for operator review. Only missing deadlines can be backfilled.
// A missing or mismatched current version must never make a draft permanent.
export function deadlineSql(previousDays: string, apply: boolean) {
  const days = parseRetentionDays(previousDays);
  const candidates = `SELECT d.id, ${days ? `v.created_at + ${days * 86_400_000}` : "0"} AS deadline
    FROM drafts d JOIN draft_versions v ON v.id=d.current_version_id AND v.draft_id=d.id
    WHERE d.deleted_at IS NULL AND d.expires_at IS NULL`;
  return apply
    ? `WITH batch AS (${candidates} ORDER BY d.id LIMIT 250)
    UPDATE drafts SET expires_at=batch.deadline FROM batch
    WHERE drafts.id=batch.id AND drafts.expires_at IS NULL;`
    : `WITH candidates AS (${candidates})
    SELECT count(*) AS eligible,
      count(*) FILTER (WHERE deadline>0 AND deadline<=unixepoch('subsec')*1000) AS expired,
      (SELECT count(*) FROM drafts WHERE deleted_at IS NULL AND expires_at IS NULL) - count(*) AS missing_version
    FROM candidates;`;
}

if (import.meta.main) {
  const [days, mode, ...extra] = process.argv.slice(2);
  if (!days || (mode && mode !== "--apply") || extra.length) {
    throw new Error("Expected previous retention in days, optionally followed by --apply.");
  }
  console.log(deadlineSql(days, mode === "--apply"));
}

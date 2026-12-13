# Recovery and reader checks

## Decide what to recover

Before enabling cleanup or changing storage, record the deployment owner, maximum acceptable outage (RTO), maximum acceptable data loss (RPO), deletion policy and approved backup retention. No production targets or backup coverage are assumed here. Record the most recent matched recovery point, restored counts, verification failures and elapsed time for each rehearsal. Compare the age of that point at simulated failure with the RPO and the elapsed time to verified service with the RTO.

1. Quiesce writers and cleanup. Take a consistent metadata snapshot and a corresponding private object copy with keys and SHA-256 digests. Protect both like production data. [DynamoDB recovery](../infra/terraform/README.md) alone cannot replace deleted S3 bytes. Check object backup availability independently for each environment.
2. Restore into isolated storage with no public ingress, schedules or production credentials. Preserve ownership, versions, deadlines, disabled and deleted state. Reapply subsequent deletions, revocations and expiry before any cutover. If these cannot be established, keep access closed. Do not restore intentionally erased content. Preserve consumed capacity and any stop latch across a rollback.
3. Verify every recoverable version against its recorded digest. Test latest and pinned GETs for live fixtures and require 404 for disabled, expired and deleted ones. Verify account isolation and revoked credentials separately. Reject missing bytes or mismatched hashes. Obtain owner approval before reconnecting any traffic. Retire the isolated copy on the agreed schedule.

After a normal Bun workspace build, run the local rehearsal from `apps/web` with `bun --bun vitest run test/operations.test.ts test/instrumentation.test.ts`. It restores a fresh SQLite snapshot with an in-memory object copy, verifies SHA-256 and loopback GETs, checks hidden and deleted links, and demonstrates that HEAD can succeed with missing bytes. It also inspects API console output and a loopback OTLP export. This fixture cannot establish hosted backup coverage, retention behavior or production recovery time.

## One reader check

Use a dedicated, non-sensitive document and a fixed revision. Store its full HTTPS URL in `POSTPLAN_CHECK_URL` and the original HTML's lowercase SHA-256 hex digest in `POSTPLAN_CHECK_SHA256`. Keep the URL out of job output. From the repository root run

```sh
bun apps/web/src/operations/check.ts --get
```

The checker makes a single unauthenticated GET without following redirects. It verifies HTTP 200, HTML, the expected draft and revision headers and the entire body digest. It accepts at most 512 KiB in ten seconds. Exit 0 means verified, 1 means failure and 2 means missing configuration or opt-in. HTTP is restricted to IPv4 loopback. Use a runner inside the intended network boundary. A failure may reflect restricted ingress, fixture expiry, a stop, exhausted capacity or missing bytes. Investigate before retrying.

No schedule is installed. On Cloudflare first inspect [lifetime headroom](../packages/cloudflare/usage/README.md). Compare two healthy guard samples. Divide each counter's increase by elapsed days, then divide its remaining balance by that daily rate. Add any proposed probe frequency to the read rate before dividing. A zero rate gives no exhaustion estimate. For example, 25,000 reads left at 99 reads/day plus one daily check gives 250 days at that pace. Budget for spikes and failed reads. Start with at most one daily check after approval and pause it on any warning.

## Failure drills

- **Cloudflare guard.** Follow the [guard recovery checklist](../packages/cloudflare/usage/README.md#recovery). Test the fake-client stop and recovery separately from Cron. From `packages/cloudflare`, run `bun run cf:test test/runtime.test.ts` against local bindings. It exercises read exhaustion, latch persistence, reinitialization and a separate cleanup failure with missing schema. Verify the actual schedule and most recent successful cleanup separately before relying on it.
- **AWS cleanup.** Run `bun run test` in `apps/cleanup`. The interruption test crosses plan and object page boundaries and retries a failed listing. In production inspect `cleanup_progress` logs for `planPages`, `objectPages`, `scanComplete` and `lastCompletedAt` (Unix seconds, null until recorded). The checkpoint in the records table uses `_cleanup` / `CURSOR`. Keep its private cursors out of reports. Repeated failures, no page progress or a stale completion time require investigation. Fix access or dependency issues and resume from the checkpoint. The age metric is the greatest age observed so far in the pass, including work processed during it. It cannot certify global backlog age or a consistent snapshot. A failed object listing stalls the pass until it succeeds.
- **Telemetry.** Compare sanitized samples against the application and Worker tests before release. Inspect downstream access logs, platform metadata, collectors, retention and permissions independently. The production Worker template enables query redaction and disables invocation logs and platform traces. Verify these settings after deployment. Application traces retain trace IDs, timing, route templates and status while dropping exception detail. Before changing Lambda's awaited flush, measure request latency with an available, slow and unreachable collector in isolation.

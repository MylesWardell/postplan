# DynamoDB cutover

## Persisted deadlines

Each successful upload sets `expiresAt` on the plan and committed intent. It is
an epoch timestamp in milliseconds, or explicit DynamoDB NULL for an upload
under zero retention. A new revision can renew an eligible draft. Owner edits
do not renew it. At the deadline the whole draft, including numbered versions,
becomes unavailable even if cleanup is paused. Changing policy affects future
uploads only. The app uses its clock when issuing each conditional write.
Keep application clocks synchronized.

**Backfill before switching existing tables.** New code hides legacy ACTIVE
rows with no deadline and will not claim them for deletion. Empty tables need
no migration. Never assign DynamoDB TTL to `expiresAt`. The separate `ttlAt`
field is for tombstones after cleanup.

1. Freeze the current retention policy. Confirm the AWS account, region and
   plans table, and rehearse on an isolated restore. Pause cleanup, drain
   uploads and owner writes, and keep them paused through verification.
   A consistent scan still spans multiple pages and is not a snapshot.
2. In the built workspace set the usual four table variables
   (`POSTPLAN_PLANS_TABLE`, `POSTPLAN_RECORDS_TABLE`, `POSTPLAN_IDENTITY_TABLE`,
   `POSTPLAN_RATE_LIMITS_TABLE`) and `AWS_REGION`. Set `PLAN_RETENTION_DAYS`
   explicitly to the **old** policy, including 90 for the former default.
   For DynamoDB Local set `POSTPLAN_DYNAMODB_ENDPOINT` to the local endpoint.
   The preview needs Scan on the plans table. Apply also needs UpdateItem.
3. Run `bun packages/store-dynamodb/src/backfill-deadlines.ts` from the repository
   root. Review the table, policy and counts. This reads the entire plans table
   in pages of up to 100 records. Counts cover ACTIVE plans, including disabled
   ones. `missing` is the number requiring changes. `expired` and `permanent`
   include both stored and proposed deadlines. The remaining plans are eligible
   with a future deadline.
4. After reviewing the preview, run
   `bun packages/store-dynamodb/src/backfill-deadlines.ts --apply`.
   Each missing deadline is derived from the existing whole-second
   `lastUploadedAt` and the frozen policy. Each write checks the state, revision,
   last upload and absence of a deadline, then increments the revision.
   Already claimed deletions and existing deadlines stay untouched. If a write
   conflicts or the run is interrupted, investigate, repeat the preview and
   resume with the same policy. Completed rows are skipped.
5. Repeat the preview. Require zero missing deadlines, matching active and
   permanent counts and an explanation for expired counts changing while time
   passed. Verify an eligible, expired and disabled draft against the old
   behavior. Switch the application and cleanup together, then resume writes
   and finally cleanup. Avoid mixed writers. If reverting before writes resume,
   keep the original policy and cleanup paused. After new writes, old code
   could expose expired drafts or silently change deadlines. Keep traffic
   paused and reconcile with a reviewed recovery plan.

Past expiry under another policy cannot be reconstructed from these rows.
Backfill preserves existing titles. The next manual title edit creates an
override that lasts until the owner chooses the document title again.

## Bootstrap rotation

Initialization checks health. Explicit seeding with the current key leaves
its revocation and usage history intact. To rotate, explicitly seed a fresh
value, verify access with it and retire the old configuration. The transaction
removes the prior lookup. User-created keys remain independent.

## Dashboard reads

List and totals each read the full account index and request consistent base
rows in groups of up to 100 unique keys. In a synthetic single-index-page run
with no throttling, the pair used two queries plus the following reads.

| Candidates | Previous GetItem calls | BatchGetItem calls |
| ---------: | ---------------------: | -----------------: |
|         25 |                     50 |                  2 |
|      1,000 |                  2,000 |                 20 |
|     10,000 |                 20,000 |                200 |

These are application call counts. The base row volume remains account-wide.
Measure consumed capacity and request latency separately on a representative
deployment. A lagging index can still omit recent inserts. The store rechecks
ownership, availability and final ordering for all returned candidates.

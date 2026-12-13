# Publication and upgrade procedures

Use the [fork CLI](cli.md) with the origin that issued the key. A successful upload saves one version. A disabled draft stays disabled, including its numbered links. Check the receipt before sharing. An owner can enable the draft in the dashboard. Access can still change after the response.

Changing a title in the dashboard saves a custom label across uploads. **Use document title** returns to the last known HTML title. Titleless uploads keep the previous title, with a filename or default for a new draft. Existing labels survive the schema change. Historical editing intent is unknown, so set a custom label explicitly to pin it.

## Cut over an existing installation

1. Record the current retention setting and approved backup window. Freeze writes, pause cleanup and drain old instances. Take a matched backup of metadata and objects and [rehearse restoration](operations.md). Keep the old policy fixed throughout cutover.
2. Apply the additive SQL migrations with the application stopped. Standalone SQLite uses `bun run db:migrate` and has no retention deadline. D1 uses the [Worker initialization procedure](../packages/cloudflare/README.md). For DynamoDB follow the [deadline migration](../packages/store-dynamodb/README.md) instead.
3. For D1, generate the preview below from the repository root. Replace 90 with the actual previous number of days, including 0 if applicable. Run the generated SELECT against the intended D1 database using the same Wrangler config and target used for initialization.

   ```sh
   bun packages/cloudflare/deploy/deadlines.ts 90
   ```

   Compare eligible and expired counts to the frozen installation. Resolve any missing versions from the backup before proceeding. Once reviewed, `bun packages/cloudflare/deploy/deadlines.ts 90 --apply` **prints** a single SQL update for at most 250 rows. Run that SQL against the same database, then repeat preview and update until eligible and missing counts are zero. Both commands only print SQL. Repeating the update never overwrites an assigned deadline.

4. Switch readers, uploaders and cleanup together. Verify current, numbered, disabled and expired URLs, totals and a new upload before reopening writes. Keep traffic closed on disagreement. Before new writes, rollback can restore the matched snapshot and old release under the old policy. After new writes, roll forward or use a deadline-aware build. An old writer could silently invalidate deadlines.

D1 and DynamoDB reject legacy rows without deadlines during transition. Uploads persist a deadline in epoch milliseconds, exposed as `expiresAt` or `null` for permanent access. A later policy change applies to the next successful upload. Zero does not cancel existing deadlines. Expiry at or before the current time is final for the ID. Create a new draft with `--new`. Cleanup may run later.

## Bootstrap credentials

Use a separate verified account key before revoking or replacing the operator-managed key. On standalone SQLite, startup creates a missing key but never rotates it. After building, set the new secret through the runtime secret source and run `bun apps/web/dist/src/db/bootstrap.js` against the intended SQLite or DynamoDB installation. Explicit seeding requires a different value to replace a revoked key. Verify the new key with `whoami`, check that the old key fails and update startup configuration. D1 initialization preserves existing rows. On D1, create and verify a named replacement through a signed-in account before revoking its previous key. See [offboarding limits](configuration.md).

## Read-only object inventory for SQLite and D1

A five-minute pending lease precedes the object PUT. Publishing the version and clearing its lease share a transaction. A lost response may still mean success. Leave uncertain objects intact. Report one bounded S3-compatible page at a time using a read-only listing credential. For R2 supply its S3 endpoint and the matching bucket. The listing consumes provider operations outside the application budget.

```sh
aws s3api list-objects-v2 --bucket "$BUCKET" --prefix drafts/ --max-keys 50 --no-paginate --output json > page.json
bun packages/store-drizzle/src/inventory.ts < page.json > report.sql
```

Keep page, cursor and results in protected storage outside the repository. The tool writes a SELECT to stdout and a JSON cursor to stderr. Execute the SELECT against the matching metadata database using a read-only client. After it succeeds, checkpoint the cursor and pass it to the next listing as `--continuation-token`. Stop at a null cursor. Retry the same page after interruption. Reduce the page size if the query exceeds the size bound.

Only objects at least 24 hours old without a matching version or live lease appear. A missing lease can mean an import or an older writer. Repeat against fresh inventory and verify the exact key, backups, pending writes and import ownership. A failed PUT may leave a lease without any object. Inspect those separately with `SELECT object_key, lease_until FROM pending_uploads ORDER BY object_key LIMIT 50` and resume by key. This procedure deletes nothing and refunds no reservations. Any reclamation requires a separate approved plan and restore rehearsal.

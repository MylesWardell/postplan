# Cloudflare usage guard

The [workflow](../../../.github/workflows/cloudflare-usage.yml) checks account-wide Workers, D1, Durable Objects and R2 usage hourly. It can stop the Worker and bucket named in [usage-policy.json](usage-policy.json).

## Configure

Update the policy's resource identifiers, zone IDs and thresholds for your deployment. Add the GitHub Actions variable `CLOUDFLARE_ACCOUNT_ID` and secret `CLOUDFLARE_USAGE_API_TOKEN`. The token needs Analytics Read, Workers Scripts Write, D1 Write, R2 Write and Account Settings Read; configured zone routes also need Workers Routes Write. PRs only run credential-free tests.

```sh
gh workflow run cloudflare-usage.yml --ref master -f mode=audit
gh workflow run cloudflare-usage.yml --ref master -f mode=monitor
gh workflow run cloudflare-usage.yml --ref master -f mode=kill
```

- `audit`: read usage and configuration without changes.
- `monitor`: stop on an account usage breach, failed enforcement check or existing stop latch.
- `kill`: stop immediately without checking analytics.

Daily metrics use a rolling 24-hour window; R2 operations use 31 days. Reports appear in Actions logs and summaries. Scheduling and analytics can lag, so this is not a billing cap.

The separate read-only `storage_budget` query reports lifetime used, remaining and limit for document reads, writes and bytes. At 10% remaining or less, or if that optional query fails, the guard emits an Actions warning and exits nonzero. A warning alone never runs stop controls. A simultaneous enforcement failure still takes precedence. A stop may omit the advisory query to avoid delaying enforcement. Check [projected exhaustion](../../../docs/operations.md#one-reader-check) before adding probes. An hourly check cannot guarantee advance notice during a burst.

## Recovery

A stop latches D1, disables Worker public URLs, removes its Cron triggers and custom domains, disables public bucket access, and removes Worker routes in the listed zones. It does not delete stored objects or restore service automatically.

1. Keep ingress closed. Review all controls, investigate the cause and compare the intended Worker routes, domains and Cron inventory with the pre-stop configuration. Resolve incomplete controls before recovery.
2. Run `audit`. Verify account usage, bucket privacy and lifetime headroom. A latched stop still reports `would_stop`. Escalate missing or exhausted capacity to the owner. Clearing the latch cannot restore it. Never reset reservations. Additional capacity or migration needs owner approval.
3. With recovery approval and the target database verified, clear only the `usage_guard.killed` flag for row 1. Re-run `audit` with ingress closed and confirm counters were preserved. A redeploy alone does not clear the latch.
4. Restore only approved ingress, keep R2 private, and run the budgeted reader check. Restore and verify intended cleanup triggers separately. If verification fails, keep ingress closed and investigate. The guard never reopens service.

Run the guard tests with:

```sh
python -m unittest discover -s packages/cloudflare/test -p 'test_*.py' -v
```

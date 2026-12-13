# Postplan product and engineering audit

13 December 2026 · [Reviewed revision 08aca0b](https://github.com/MylesWardell/postplan/tree/08aca0bf20212ad3d6103a252db593fa52881590) · [Audit brief](https://gist.github.com/brijr/6809932c3d9a703c55956f99fd6b307b)

[Decision](#decision) · [Workflows](#workflows) · [Findings](#findings) · [Design](#design) · [Inventory](#inventory) · [Roadmap](#roadmap) · [Verification](#verification)

## Decision

**Keep the publishing service. Fix the destination of the first upload before encouraging more self-hosted use.** A person can follow the key page exactly and prepare a request containing their key and document for a different service. A local interception reproduced this with dummy data. There is no evidence here of an actual disclosure.

Next, make the service tell the truth about a link. “Saved”, “available to readers” and “removed from storage” describe different outcomes. Today the CLI can offer an inaccessible link, an expired draft can count as published, and a failed update can leave HTML behind after cleanup. These deserve attention ahead of a new frontend or a database migration.

The core product works. A developer or agent can publish one HTML file, revise it at the same address and send someone a particular revision. Readers get the document without an account in the application, subject to network access. Owners get search, history, metadata editing and access controls. There is no evidence that collaborative editing, billing or a hosted marketplace would increase its value.

The [fork's stated constraints](../README.md#deployment-options) are personal use at very low cost on Cloudflare and company use on AWS. The local Bun installation also supports self-hosting. I would judge success by correct first uploads, reliable retrieval, predictable retirement and operating effort. There is no customer research, revenue, production incident or billing data in this assessment.

## Workflows

```text
Terminal or agent                       Owner in browser
  file + Git/CI context                   Shoo sign-in, signed cookie
  local key + saved draft ID              dashboard and native forms
            |                                       |
       bearer HTTP                          in-process caller
            |                                       |
  Hono upload handler       other REST via oRPC     |
            +----------------------+----------------+
                                   |
                      account and draft contracts
                                   |
                +------------------+------------------+
                |                  |                  |
             SQLite + S3        D1 + R2         DynamoDB + S3
             one process       Worker + DO       Lambda + cleanup
                |                  |                  |
                +------------------+------------------+
                                   |
                   public lookup, then object read
                      latest or numbered HTML
```

**What earns its place**

- **Sign in and authorize.** [Shoo](../apps/web/src/auth/shoo.ts) uses PKCE and verifies issuer, audience and ES256. The [callback](../apps/web/src/auth/handlers.ts) checks login rules and resolves a stable identity. [Session mutations](../apps/web/src/auth/session.ts) check origin. [API context](../apps/web/src/lib/api-context.ts) rejects bad credentials. Ownership comes from that context. The [legacy public owner](../packages/store/src/upload-auth.ts) cannot publish again.
- **Publish.** [Hono](../apps/web/src/application.ts) separates draft hosts before application routing. The [upload handler](../apps/web/src/lib/upload-http.ts) meters IP, authenticates, meters key, bounds decoding, validates input and calls the store. Cloudflare first [buffers a bounded body](../packages/cloudflare/src/request-pipeline.ts). Do not promise that every gateway avoids reading bytes before admission. Invalid HTML returns actionable 422 details. The [CLI](../apps/cli/src/commands/upload.ts) saves the mapping after success.
- **Commit.** [SQLite](../packages/store-drizzle/src/client.ts) uses an immediate transaction. [D1](../packages/cloudflare/src/database.ts) batches the SQL. Both check ownership again within the write. [DynamoDB](../packages/store-dynamodb/src/dynamo-drafts.ts) records an intent, writes the object, then conditionally publishes version, event and pointer together. A competing revision can retry. Preserve distinct version numbers for simultaneous, intentional uploads.
- **Read and manage.** [Public serving](../apps/web/src/frontend/drafts.ts) resolves metadata before reading bytes. Latest, numbered and raw routes share visibility rules and return HTML without a wrapper. Browser policy blocks scripts and forms but permits HTTPS images. A private bucket does not authenticate the reader. [Optional AWS ingress restrictions](../infra/terraform/README.md#vpn-protected-cloudfront-ingress) are an additional boundary. The [dashboard](../apps/web/src/frontend/views/dashboard.tsx) uses labelled filters, native navigation and text status. Keep the [focus styles](../apps/web/public/assets/styles.css) and [typed delete confirmation](../apps/web/src/frontend/router.tsx).
- **Operate.** The [Cloudflare guard](../packages/cloudflare/usage/README.md) can stop traffic and cleanup. [Reservations](../packages/cloudflare/src/application-storage.ts) deliberately survive failures and deletion. [AWS](../infra/terraform/README.md) separates app and cleanup roles, keeps cleanup opt-in and documents acceptance before traffic. The [local CPU comparison](../benchmark/cloudflare/README.md) explains why admission order matters and explicitly excludes remote latency. Preserve these boundaries.

History supports evolution in place. The [authentication change](https://github.com/MylesWardell/postplan/commit/9577d81e6e680178e02e7e12e53a0341b8ef3060) and [admission change](https://github.com/MylesWardell/postplan/commit/7d5a5c39dbf51776011406c65ccfeb7b24e58ef7) tightened publication. [Company ingress](https://github.com/MylesWardell/postplan/commit/77fd4c8b19aca6b949290421f5250e709188cd46) and [optional telemetry](https://github.com/MylesWardell/postplan/commit/82f3c8e5bbacc325dfa03f42bee51fcdf335bf55) address different operator needs. Collapsing the deployments would lose that choice.

## Findings

[Destination](#destination) · [Expiry](#expiry) · [Revocation](#revocation) · [Object recovery](#object-recovery) · [Publication status](#publication-status) · [Read cost](#read-cost) · [Retries](#retries) · [Contract drift](#contract-drift) · [Usability](#usability) · [Operations](#operations)

**Evidence key.** Reproduced means an isolated experiment on this revision. Traced means source or configuration inspection. Inferred consequences need field evidence. Estimates assume one engineer familiar with the repo. Small means up to two days, medium means several days, large means multiple weeks. Migration risk refers to existing users and data. Each acceptance check below is proposed unless described as observed.

### Destination

**P0 · REPLACE the global credential association. Reproduced.** The [key page](../apps/web/src/frontend/views/keys.tsx) shows `postplan auth set <key>` without the issuing server. [State](../apps/cli/src/state.ts) resolves URL and key independently. The [client](../apps/cli/src/api.ts) attaches the selected key. The [upload command](../apps/cli/src/commands/upload.ts) also includes document contents and [repository context](../apps/cli/src/metadata.ts). A server rejecting the request would already have received the credential.

On a fresh synthetic home the rendered command saved a dummy key. Intercepting the built CLI before network I/O showed a POST to `https://postplan.dev/api/uploads` with that bearer and the sample HTML. With a saved company URL, overriding the URL for `list` reused the same bearer at a second origin. File mappings also use path alone. Switching accounts or deployments can select an unrelated draft ID. Store ownership checks still apply.

- **Contain now** (small, low risk). Show the configured application origin with `auth login --api-url`, using the [apex URL helper](../packages/store/src/public-url.ts) for wildcard hosts. Prefer the prompt over embedding a key in a shell command. Make fork installation explicit. The [guide](cli.md) starts with a registry command but says the fork is unpublished. For existing installations verify the configured target before sending anything. If a wrong destination is confirmed, revoke and replace the affected key and review the document exposure.
- **Then bind state** (medium, medium risk). Save the effective origin verified by [login](../apps/cli/src/commands/auth.ts), including one supplied through the environment. Scope stored keys by origin and mappings by origin, account and path. Require explicit pairing for unattended credentials. Preserve existing files during transition. Ask once about ambiguous legacy state before any request. This costs a setup step.
- **Accept** when clean, legacy, wildcard, environment and two-server fixtures either contact the chosen origin with its own key or stop before sending. A second account on the same host must never inherit the first account's draft selection. Include a no-network assertion for mismatches.

### Expiry

**P1 · REFACTOR lifecycle rules. Reproduced on local D1.** [Cloudflare](../packages/cloudflare/src/database.ts) wraps only public lookup with a retention check. [Shared SQL](../packages/store-drizzle/src/draft-queries.ts) counts non-disabled, non-deleted drafts as published and permits owner updates until [cleanup](../packages/cloudflare/src/cleanup.ts) marks deletion. With a 100-day-old version and the 90-day default, public lookup returned nothing, published count was one, and an upload before cleanup restored public access to version one. [DynamoDB availability](../packages/store-dynamodb/src/dynamo-drafts.ts) rejects expired targets. Standalone SQLite intentionally has no retention deadline.

A previously shared link can work again depending on when cleanup ran. The [Worker runbook](../packages/cloudflare/README.md) asks operators to add Cron separately. Checked-in [production configuration](../packages/cloudflare/wrangler.production.jsonc) does not establish the live schedule.

Changing configuration also changes eligibility. Before cleanup, the same 100-day-old D1 draft became readable when the window increased to 120 days or was set to zero. This follows the current rolling policy. It matters if users expect expiry to be final.

**Recommendation** (medium to large, medium risk). Make expiry final for that ID. Persist a deadline on each successful upload using the policy then in effect. Use the same deadline for read, list, totals, detail, cleanup and the conditional update itself. A later configuration change governs future uploads. Zero means no deadline for those uploads. Never extend an already expired record implicitly. Offer a new draft afterward.

This changes current policy semantics. Preview affected counts, freeze policy changes during backfill, derive existing deadlines from the last upload and policy at cutover, then compare results before switching readers and writers together. Preserve previously claimed deletions. Past unrecorded expiry under older policies cannot be reconstructed reliably. If owners need retroactive policy changes, require an explicit reviewed migration.

**Accept** with a fixed clock just before, at and after cutoff, cleanup stopped, a concurrent upload crossing the boundary and numbered reads. Raise retention or set it to zero after expiry and verify that the old ID stays unavailable. A fresh upload under zero should remain eligible. Check totals, both adapters and time precision.

### Revocation

**P1 · IMPROVE bootstrap key handling. Reproduced on SQLite.** [Startup](../apps/web/src/index.ts) calls [initialize](../packages/store-drizzle/src/index.ts). [Seeding](../packages/store-drizzle/src/account-queries.ts) resets the bootstrap row's revocation on conflict. Lookup succeeded, failed after revocation and succeeded after initialization with the same configured value. This concerns the configured bootstrap key. [D1 initialization](../packages/cloudflare/deploy/initialize.ts) ignores existing rows and [Dynamo startup](../packages/store-dynamodb/src/index.ts) checks health. Explicit [Dynamo seeding](../packages/store-dynamodb/src/dynamo-accounts.ts) can reset that key.

**Recommendation** (medium, medium risk). Preserve revocation on ordinary restart. Separate intentional rotation from initialization and label operator-managed keys. Until then remove a revoked bootstrap value from startup configuration before restarting. Give installations relying on environment rotation a documented transition and test access to a replacement first.

**Accept** when restart with the old value leaves the key unusable, existing user keys remain unchanged and explicit rotation admits only the new key. Also document the separate offboarding boundary. Login rules run at callback. Previously issued 30-day cookies and other keys have independent lifetimes. Confirm the required offboarding window before building account-wide session invalidation.

### Object recovery

**P1 · MISSING reconciliation for SQL-backed uploads. Reproduced on local D1.** [Upload](../packages/store-drizzle/src/draft-queries.ts) stores HTML before committing metadata. In a local race, the owner deleted the draft after the second object write. The update correctly failed with `NOT_FOUND`. Two [cleanup](../packages/cloudflare/src/cleanup.ts) runs left zero version rows and one R2 object. The cleanup query can only find registered versions. This is retained content, with no demonstrated public read path. [SQLite](../apps/web/DATABASE.md#sqlite) also acknowledges failed-write orphans. Its ordinary delete is logical.

**Recommendation** (medium for inventory, high risk for removal). Start with a read-only report of aged objects lacking metadata. Bound scans by cost and retain progress. For reliable reclamation record a pending write before storage, commit its reference atomically with the version and fence expired writers before considering removal. [AWS cleanup](../packages/store-dynamodb/src/cleanup.ts) already demonstrates why uncertain commits and imported objects need rechecks. Extra writes cost money. Do not copy the entire AWS state machine or refund lifetime reservations.

**Accept** by interrupting before and after each write, losing a commit response and racing deletion. A second pass converges. Live, imported and in-flight bytes survive. Require a separate approved removal plan and restore rehearsal before any destructive sweep.

### Publication status

**P1 · IMPROVE the upload receipt. Reproduced on SQLite.** Disable a draft, then upload a revision. The API returned 200 and version two with no warning. Both latest and numbered URLs returned 404. [Detail](../apps/web/src/frontend/views/detail.tsx) hid the main public action but still linked the versions. Re-enabling made both return 200. Deleting made both return 404. Suppressing access works as intended. The [success schema](../packages/api/src/schemas/index.ts) and [CLI output](../apps/cli/src/commands/upload.ts) give senders no indication that recipients cannot use the links.

**Recommendation** (small for UI and warning, medium for contract, low migration risk). Keep disabled updates private. Return visibility at commit, initially via the existing warnings field for old clients, then an additive typed field. Print “Saved v2. Public access is disabled.” Render disabled versions as history without public anchors. Show enable as an explicit owner decision. Visibility is a snapshot. Network gates and later changes can still block a reader.

**Accept** with disabled update, re-enable and delete across latest, raw and numbered URLs, CLI and SSR. Check that publication never changes implicitly and old clients still decode the response.

### Read cost

**P1 · REFACTOR DynamoDB dashboard reads. Reproduced call growth, production impact unmeasured.** The [loader](../apps/web/src/frontend/loaders.ts) asks for 25 rows and totals in parallel. Both use [listAvailablePlans](../packages/store-dynamodb/src/dynamo-drafts.ts), which loads the full account index through a [paginating query](../packages/store-dynamodb/src/dynamo.ts), then awaits one consistent get per candidate in sequence. Filtering and slicing happen afterward. With 1,000 synthetic candidates the real list and totals functions returned 25 rows and totals for 1,000 using two helper queries and 2,000 gets. That excludes index pagination and authentication. The [CLI](../apps/cli/src/commands/list.ts) repeats the list work per page.

This trades latency and read cost for fresh ownership and availability checks. The [Lambda timeout](../infra/terraform/app/runtime.tf) is 25 seconds. No timeout or actual AWS cost was measured.

**Recommendation** (medium, low risk for an initial change). Benchmark representative accounts first. Batch the consistent reads, retry unprocessed keys and keep the full candidate set, filters and final sort. Offer exact totals on demand if owners accept that tradeoff. This reduces serial round trips while retaining account-wide read volume.

The [index](../infra/terraform/app/data.tf) orders by update time and can lag. In a synthetic stale-order case, the last of 1,000 index candidates ranked first after re-reading the base records. Stopping early would miss it. A composite tie-break key alone cannot fix lag. Defer early stopping unless the store can guarantee the required ordering or the product explicitly accepts weaker freshness.

**Accept** with 25, 1,000 and 10,000 candidates, sparse filters, identical timestamps across pages, stale index order, deleted entries and interrupted batch reads. Compare every page and total with today's results for the same input. Require fewer serial round trips and no missing or duplicate rows on stable data. Record calls, capacity and p95 separately.

### Retries

**P2 · MISSING recovery after an uncertain upload. Reproduced replay, inferred frequency.** Two identical create requests returned 201 with distinct IDs. This is legitimate for deliberate copies. A lost response is different. [Local state](../apps/cli/src/state.ts) is written after the server commits and before the CLI prints success. A failed save, a damaged JSON file silently treated as empty, or competing read-modify-write operations can lose the association. [Dynamo intents](../packages/store-dynamodb/src/dynamo-drafts.ts) use fresh server IDs per call. They do not identify a retried client operation.

**Recommendation** (small now, larger if frequent). Print the receipt even if mapping persistence fails, distinguish missing from unreadable state, use atomic file replacement and serialize competing writers. Offer explicit recovery via `list` and `--draft`. Do not retry an uncertain create automatically. If support evidence warrants it, persist a client operation ID before sending and deduplicate within the authenticated account for a bounded window. Bind it to the request payload and reject conflicting reuse. Content hashes alone would suppress intentional copies.

**Accept** when a read-only state directory still yields the committed ID, overlapping saves retain both files, and malformed state stops safely. Before enabling retries, drop the first response after commit. One operation must yield one version and an intentional `--new` must still create a distinct draft.

### Contract drift

**P2 · IMPROVE integration guidance. Reproduced.** The generated upload operation had no security requirement and listed 200, 201, 400, 422, 429 and 500. An unauthenticated upload returned 401. A valid dashboard cookie alone got 401 from `GET /api/drafts`. The [contract](../packages/api/src/index.ts) uses the public base for upload. The [HTTP implementation](../apps/web/src/lib/upload-http.ts) enforces a key and can also return 413 or 415. [REST](../apps/web/src/api.ts) disables sessions while the [SSR caller](../apps/web/src/frontend/context.server.ts) enables them.

The [architecture guide](architecture.md) names beta.35 while the [catalog](../package.json) pins beta.45. [Configuration](configuration.md) still describes anonymous uploads and session ownership in places. The [agent instructions](../apps/cli/skills/postplan/SKILL.md) target the original service. Integrators can choose the wrong client or misdiagnose authentication failures.

**Recommendation** (small, low risk). Declare bearer authentication and actual failure responses in the shared contract. Retain the fast HTTP path. Align fork instructions and drop duplicated version pins from prose. Explain that inline classic scripts can pass [validation](../packages/store/src/html-policy.ts) but will not run in the hosted viewer. External images can still cause requests.

**Accept** by comparing the generated operation with real HTTP results for missing key, unknown target, oversized body, unsupported encoding, invalid HTML, quota denial, create and update. Test a signed-in browser and a bearer client separately. Keep in-process admission differences explicit.

### Usability

**P2 · IMPROVE title ownership. Reproduced.** Saving an editorial title worked. Uploading a document with a title replaced it while the description survived. Both [SQL](../packages/store-drizzle/src/draft-queries.ts) and [DynamoDB](../packages/store-dynamodb/src/dynamo-drafts.ts) prefer the incoming document title. Owners can lose the label they use to find work.

**Recommendation** (small for copy, medium for persistence). Explain the current rule beside the field. If users expect a durable label, store a nullable owner override from the next manual edit and offer “Use document title”. Preserve existing titles at migration. Historical intent cannot be inferred reliably. Test edit, re-upload, clear override, search and titleless documents on both stores.

**P3 · SIMPLIFY narrow layouts. Reproduced.** In headless Chrome at 320 CSS pixels the [home](../apps/web/src/frontend/views/home.tsx) document measured 349 pixels wide. The third feature card extended past the viewport. The [three-column grid](../apps/web/public/assets/styles.css) persists at the narrow breakpoint. The key table scrolled within its container. That is a separate, intentional overflow boundary.

**Recommendation** (small, low risk). Stack the home feature cards when they cease to fit. Preserve compact dashboard counts. Verify 320, 390 and desktop widths, keyboard focus, long names and zoom. Check that owners can reach revoke, version history and confirmation without horizontal page scrolling. No full accessibility conformance claim.

### Operations

**P2 · IMPROVE recovery and privacy evidence. Traced.** [DynamoDB tables](../infra/terraform/app/data.tf) have seven-day point-in-time recovery for durable data. The [AWS runbook](../infra/terraform/README.md) specifies no S3 versioning. Restoring metadata alone cannot recreate a removed object. Actual backup arrangements are unknown. [Health](../apps/web/src/frontend/router.tsx) checks the store. [HEAD](../apps/web/src/frontend/drafts.ts) skips the object read. Either can succeed while a document GET fails.

[Server tracing](../apps/web/src/instrumentation.ts) normalizes common identifiers in span names but also records raw path and hostname. [Worker failures](../packages/cloudflare/src/request-pipeline.ts) include the path and peer address. The [production template](../packages/cloudflare/wrangler.production.jsonc) disables query-string redaction. These are configuration and source observations. Actual exported fields, retention, access and costs were not inspected.

**Cloudflare has a separate lifetime ceiling.** In a local [storage](../packages/cloudflare/src/application-storage.ts) test with the stop latch clear, read 250,000 succeeded. The next read of the same object failed with `TOO_MANY_REQUESTS`. Document GET depends on that reservation even when HEAD works. Clearing the latch cannot restore spent capacity. Track remaining reads, writes and bytes and project exhaustion before scheduling probes.

**Recommendation** (medium, low risk for rehearsal). Define what is recoverable versus intentionally erased, agree recovery time and data-loss targets, then restore a matched metadata and object fixture in isolation. Verify hashes and visibility, including deleted drafts. Add a low-frequency synthetic GET within budget. Review sanitized sample logs and traces for link identifiers, query values and personal data. Keep correlation IDs and route templates. Measure collector failure latency before changing Lambda's awaited flush.

**Accept** when a missing object fails the synthetic check, the restore meets agreed targets, deleted links stay unavailable and telemetry samples omit sensitive values. Rehearse read exhaustion with alerts before the last reservation. Preserve counters through reinitialization. Require owner approval for added capacity or migration. Drill usage-guard recovery and scheduled cleanup failure separately. The [AWS alarm](../infra/terraform/app/monitoring.tf) uses age from [the processed scan](../packages/store-dynamodb/src/cleanup.ts). A partial scan cannot certify backlog age globally. Check cursor progress across interrupted runs.

## Design

**Starting fresh**, I would choose one TypeScript application built around publish, retrieve and retire. Keep Hono for routing and server-rendered forms, Zod and a single typed HTTP description for the CLI and OpenAPI, and a small store interface for account and draft operations. For these few pages I would initially omit Astro and the second RPC contract layer. In the existing fork their build integration and typed provider tests already work. Removing them has no demonstrated payback.

Three credible choices inform that decision.

- A single Bun process with SQLite and object storage is the simplest self-hosted option. It needs a persistent volume, backups and one writer deployment. It does not meet both managed hosting goals.
- A Worker-only service with D1 and R2 keeps personal costs and operational effort low. It still needs budget and cleanup controls and would move the company deployment outside its intended AWS environment.
- **Choose one application with platform adapters** while both environments have owners. Share policy, wire formats and acceptance tests. Leave SQL batching, conditional writes, gateway trust, quotas and secret loading with the platform. This costs a larger test matrix. Splitting the service into independently deployed microservices would add failure boundaries to a workflow that already spans two stores.

### Ownership and experience

1. **Connection** belongs to the CLI. Show the deployment and verified account before first use. Store an origin-bound credential and a per-account file association. Support non-interactive, explicit CI settings. Never infer authority from Git metadata.
2. **Account** owns identities, keys and drafts. Keys authenticate writers. A reader needs a reachable link under the deployment's ingress policy. State this at publication. Keep public draft hosts separate from application routes.
3. **Draft** owns presentation metadata, visibility, latest version and last successful upload. Each immutable **version** owns object key, digest, provenance and sequence. A shared policy defines eligibility. Each store enforces it again when committing. Metadata edits do not extend retention.
4. **Receipt** names the draft, version, visibility at commit, expiry when applicable and recovery action. Distinguish a moving link from a pinned revision. Keep existing URLs. When disabled, show saved history and an explicit enable action. Never require enabling access to learn what happened.
5. **Retirement** separates immediate visibility from eventual reclamation. Keep deletion state durable until object and metadata work completes. Show operators stalled work, oldest pending age, remaining reservations and the last complete pass. Avoid promising erasure where only logical removal exists.

```text
                      explicit disable
    published ----------------------------> disabled
        ^                                     |
        +----------- explicit enable ---------+
        |                                     |
        +----- owner delete or deadline ------+
                            |
                       unavailable
                            |
               retryable storage cleanup
                            |
                 retired under local policy

    Successful revision while eligible preserves visibility.
    A failed write never moves the latest pointer.
```

This is a proposed policy. Expiry is optional. Retention disabled must still allow explicit deletion. In the current SQL self-hosted mode retirement can end at logical removal.

## Inventory

| Area                                               | Decision | Difference from the target                                                                                                                                        |
| -------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static bytes, raw aliases and version URLs         | KEEP     | Preserve sharing and pinned links through every migration.                                                                                                        |
| Identity, owner checks, admission and native forms | KEEP     | Extend tests for revocation and lifecycle transitions.                                                                                                            |
| CLI state and setup                                | REPLACE  | Separate destinations and accounts. Retain a reversible legacy import.                                                                                            |
| Store boundaries                                   | KEEP     | Different atomicity mechanisms are justified.                                                                                                                     |
| Publication and expiry                             | REFACTOR | Move shared policy out of scattered predicates. Enforce it at commit.                                                                                             |
| SQL object recovery and uncertain retries          | MISSING  | Add evidence of unfinished work and a recovery path.                                                                                                              |
| Dashboard reads and history                        | IMPROVE  | Bound Dynamo reads first. Both stores currently return all versions in detail. Page history only if measured sizes warrant it.                                    |
| API description, title editing and receipts        | IMPROVE  | Match actual authority and preserve user intent.                                                                                                                  |
| Build and server layers                            | SIMPLIFY | Avoid another dispatcher. Compare maintenance and build cost before collapsing working layers.                                                                    |
| Stale guidance                                     | REMOVE   | Drop obsolete anonymous-upload advice, embedded package pins and [framed viewer comments](../packages/store/src/html-policy.ts) after verifying current behavior. |
| Operations and cost                                | IMPROVE  | Prove recovery across stores and distinguish alarms from caps.                                                                                                    |

**Limits on simplification.** No evidence here justifies deleting a provider, dependency or infrastructure stack. [CI](../.github/workflows/ci.yml) exercises the CLI, server, Worker, DynamoDB and container builds. Some integration coverage is conditional. The [Terraform](../.github/workflows/terraform.yml) and [usage guard](../.github/workflows/cloudflare-usage.yml) jobs are path-filtered. A green documentation change cannot certify those deployments.

## Roadmap

### Ten next actions

In order of expected value, with parallel work indicated below. Each action inherits the acceptance checks in its finding.

1. **P0** Correct the [self-hosted setup instructions](#destination) in the UI, CLI and agent guide. Verify the actual outbound target.
2. **P0** Bind saved credentials and file associations to their intended context. Gate legacy and unattended use before sending.
3. **P1** Preserve [bootstrap revocation](#revocation) across restarts and document deliberate rotation.
4. **P1** Agree on [expiry](#expiry) and prevent expired history from silently returning.
5. **P1** Make [disabled receipts](#publication-status) and version history reflect reader access.
6. **P1** Inventory [unreferenced objects](#object-recovery) without deleting anything. Prove safe recovery before proposing reclamation.
7. **P1** Measure [dashboard reads](#read-cost) and reduce serial reads without losing fresh ordering. Keep correctness checks during optimization.
8. **P2** Make [local save failures](#retries) recoverable. Quantify uncertain outcomes before adding server-side deduplication.
9. **P2** Fix [contract drift](#contract-drift) and test the generated description against HTTP behavior.
10. **P2** Rehearse [restore, telemetry review and guard recovery](#operations) with isolated fixtures.

### If I owned the next year

- **First week.** Ship the destination guidance first. Start the CLI transition and revocation work independently. Record baseline counts for failed first uploads, disabled-link confusion and reads per dashboard request using non-sensitive aggregates. Do not claim those baselines exist yet.
- **Weeks 2–6.** Release origin binding with a backup of old state, explicit migration and a way to reselect a target. Roll back to explicit URL and credential entry if necessary. Avoid reinstalling unsafe fallback behavior. In parallel ship truthful receipts and align the spec. Run expiry comparisons read-only before enforcing the new policy.
- **Months 2–3.** Rehearse restoration before changing cleanup. Introduce additive pending-write records, deploy compatible readers first, then writers. Keep removal disabled while comparing candidates against fixtures and inventory. Roll back writers independently and preserve records for investigation. Test Dynamo read changes against the previous result set before changing pagination.
- **Months 4–6.** Review onboarding with a new developer and an automation owner. Test title expectations, terminal recovery and the small-screen fixes. Track first successful share, link availability, orphan age, object retrieval failures and dashboard cost. Separate expected disabled and expired reads from service failures. Revisit retry IDs and account-wide revocation only with evidence of need.
- **Months 7–12.** Repeat restore and failure drills. Compare hosting cost and maintenance time per active deployment with its owner. Keep adapters with real users. If a deployment is retired, require an explicit migration preserving IDs, hashes, timestamps and URL routing, a write freeze, a verified copy and a rollback window. Defer billing, teams, rich editing, live collaboration and framework migration absent demand.

**What could change this plan?** For a small trusted installation with one endpoint, whole-account reads and operator-managed bootstrap credentials may be reasonable. A bound credential adds friction, exact totals aid navigation, and automatic renewal may be valued. An engineer could favor documenting renewal or retaining exact totals after measuring usage. I would still fix unintended destinations, make revocation durable and state whether a link works. Those changes protect the product's central promise without a rewrite. Additional indexes, periodic scans and intent records must earn their storage and operating costs.

## Verification

Local evidence at the reviewed revision used Bun 1.4.4 and Node 26.8.2 on Windows. Experiments used synthetic credentials and disposable data. These are observations of current behavior. None of the proposed fixes was applied.

| Evidence           | Method and result                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace          | `bun install --frozen-lockfile` and `bun run check` succeeded. The default run skipped two DynamoDB integration tests without an endpoint. [Concurrency](../apps/web/test/concurrency.test.ts), [SSR](../apps/web/test/ssr.test.ts) and [admission](../apps/web/test/upload-admission.test.ts) provide useful regression coverage. |
| Additional suites  | Benchmark typecheck and four benchmark tests passed. Worker build, 18 Worker tests, Worker typecheck, 15 Python guard tests and two Node edge tests passed. Local Worker HTTP acceptance passed. After setting the stop latch and reinitializing, the dashboard returned 503. No new production CPU benchmark was run.             |
| Destination        | Use the compiled CLI with an isolated home and no Postplan environment values. Replace fetch before loading the CLI, inspect only the request destination and presence of synthetic markers, then return a local error. Never send the sample to a live service.                                                                   |
| HTTP and lifecycle | Use the [built server fixture](../apps/web/test/start-server.ts), an in-memory SQLite database, a map for objects and a signed test session. Exercise real forms and HTTP over loopback. Replay create, rename, disable, upload, read both links, enable and delete. Reinitialize the same store after revoking its bootstrap key. |
| Worker races       | Use the [D1 fixture](../packages/cloudflare/test/store.test.ts) with local R2. Backdate the latest version 100 days and compare public lookup, totals and re-upload before cleanup. In a separate case delete during the second object write and run cleanup twice beyond the grace period.                                        |
| Read volume        | Supply 1,000 active candidates to the list and totals functions with counting query and get doubles. This measures application calls, not consumed capacity, service latency or live traffic.                                                                                                                                      |
| Layout             | Render local server HTML and the repo stylesheet offline in Chrome at 320, 390 and 1280 CSS pixels. Inspect home, sign-in, dashboard, disabled detail and keys. Measure document and scroll-container widths. No external sign-in or assistive-technology testing.                                                                 |

**Still unknown.** Live ingress and Cron configuration, deployed key practices, actual disclosures, recovery targets, traffic, costs, real user preferences and production telemetry contents. No live account inspection, infrastructure mutation, external publication of draft data or production migration was needed.

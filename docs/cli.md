# Postplan CLI

This fork is unpublished. Build it from the workspace root with Bun and run the resulting executable with Node.js.

```sh
bun install --frozen-lockfile
bun run build --filter=postplan...
node apps/cli/bin/postplan.js auth login --api-url https://plans.example.com
node apps/cli/bin/postplan.js whoami
```

Replace the example with the **application origin that issued your key**. For a wildcard deployment such as `https://*.plans.example.com`, use `https://plans.example.com`. For local development, use the actual local port. Include the scheme and omit paths. The CLI refuses redirects.

Open the printed address on any device, sign in and generate a key. Paste only the token into the terminal prompt. Login verifies the account and saves the origin, including one supplied via `POSTPLAN_API_URL`. Check the server and account shown by `whoami` before uploading. Clear environment overrides first if you want to check a saved login.

To install this fork elsewhere, run `bun run pack:cli` and install the resulting local tarball from `dist/` with your package manager. The installed `postplan` command replaces `node apps/cli/bin/postplan.js` in these examples.

## Upload and revise

```sh
node apps/cli/bin/postplan.js upload ./plan.html --description "Q3 warehouse migration plan"
node apps/cli/bin/postplan.js list
node apps/cli/bin/postplan.js upload ./plan.html
```

The upload includes the HTML, filename and Git and CI context when available. Review the document before sharing. The viewer blocks script execution and form submission even if validation accepts inline classic scripts. HTTPS images can make external requests.

The CLI checks the account before each upload. The same absolute path on the same origin and account updates its saved draft. Use `--new` for a separate draft or `--draft <id>` for a specific revision target. Either choice updates the local association after success. Omitting `--description` preserves the dashboard description. Use `list` to see IDs across all pages, or `list --json` for machine-readable output.

The latest and raw links follow future revisions. The version link pins this upload. A disabled update stays disabled until the owner explicitly enables access. New servers report visibility and any expiry at commit. Older servers can omit both fields. Network restrictions and later changes may still prevent reading a link.

## Choose a server or automate

The CLI keeps one key per origin under `~/.postplan`. Protect this directory as it contains plaintext credentials. Use `--api-url` to select a saved server for one command or set `POSTPLAN_API_URL` for the shell. Otherwise the last login or `auth set` selects the server. There is no built-in default. The compatibility command `auth set <api-key> --api-url <origin>` skips verification and can expose the key in shell history. Prefer the login prompt.

In CI, set **both** `POSTPLAN_API_URL` and `POSTPLAN_API_KEY` in the job, injecting the key from secret storage. This pair takes precedence over saved logins. A conflicting `--api-url` stops the command before any request. An API key is required even with an active browser session.

## Upgrade and recover

- **Older installations** keep their original `credentials.json`, `config.json` and `drafts.json`. The CLI never sends an unbound key. Log in explicitly, check `list`, then select `--draft <id>` once for each old path or use `--new` for a fresh draft. Anonymous drafts cannot be updated. If an old key went to the wrong server, revoke and replace it and review what was uploaded.
- **Unreadable state** stops automatic selection. Check permissions and restore a known-good backup before continuing.
- **Upload succeeded but the mapping failed** means the server saved a version. Keep the printed ID, repair local permissions and use `--draft <id>` on the next revision. The CLI exits with an error so automation can flag the missing mapping.
- **Outcome unknown** means a version may already exist. The CLI never automatically retries. Check `list` and dashboard history on the same server and account before deciding whether another upload is needed. Repeating a create can produce a second draft.

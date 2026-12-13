# Postplan CLI

This fork is unpublished. From the workspace root, build the CLI and replace the example origin with the server that issued your key.

```sh
bun run build --filter=postplan...
node apps/cli/bin/postplan.js auth login --api-url https://plans.example.com
node apps/cli/bin/postplan.js whoami
node apps/cli/bin/postplan.js upload ./plan.html
node apps/cli/bin/postplan.js list
```

Open the printed address and paste only the generated token at the terminal prompt. Verify the server and account before uploading. For automation, pair `POSTPLAN_API_KEY` with `POSTPLAN_API_URL`. There is no default server.

The CLI saves credentials per origin and file associations per origin and account in `~/.postplan`. After upgrading, log in explicitly and use `list` to choose `--draft <id>` for each legacy mapping or `--new` for a new draft. Check the account history before repeating any upload with an uncertain result.

Run `bun run pack:cli` to create a tarball in `dist/` with the executable, source map and agent skill. Install that local tarball to use the `postplan` command.

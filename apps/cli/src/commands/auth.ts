import { once } from "node:events";
import readline from "node:readline/promises";

import type { Command } from "commander";

import { createApiClient, currentAccount } from "../api";
import { CliError } from "../errors";
import { loginOrigin, saveCredentials } from "../state";
import { apiUrlOption, type ApiUrlOptions } from "./options";

export function registerAuthCommand(program: Command): void {
  const auth = program.command("auth").description("Manage CLI authentication.");

  auth
    .command("set")
    .description("Save an API key for an explicit origin without verifying it. Prefer auth login.")
    .argument("<api-key>", "Postplan API key")
    .addOption(apiUrlOption())
    .action((apiKey: string, options: ApiUrlOptions) => {
      const apiUrl = loginOrigin(options.apiUrl);
      if (!apiKey.trim()) {
        throw new CliError("Missing API key. Nothing saved.");
      }
      saveCredentials({ apiKey: apiKey.trim(), apiUrl });
      console.log(`Postplan credentials saved for ${apiUrl}. Check with postplan whoami.`);
    });

  auth
    .command("login")
    .description("Log in by pasting an API key from the browser. Works over SSH.")
    .addOption(apiUrlOption())
    .action(async (options: ApiUrlOptions) => {
      const apiUrl = loginOrigin(options.apiUrl);

      console.log("Open this in your browser (any device):\n");
      console.log(`  ${apiUrl}/cli/auth\n`);
      console.log("Sign in, generate a key, then paste it below.\n");

      const apiKey = await promptApiKey();
      if (!apiKey) {
        throw new CliError("No key entered. Nothing saved.");
      }

      const account = await currentAccount(createApiClient({ apiUrl, apiKey }));

      saveCredentials({ apiUrl, apiKey });
      console.log(
        `\nLogged in to ${apiUrl} as ${account.accountName} (key: ${account.apiKeyName}).`,
      );
    });
}

async function promptApiKey(): Promise<string> {
  console.log("Paste your API key:");
  const rl = readline.createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
  try {
    // rl.question never resolves if stdin closes (EOF/ctrl-d) — race the close
    // event so that path resolves to an empty key instead of exiting 0 silently.
    const answer = await Promise.race([rl.question(""), once(rl, "close").then(() => "")]);
    return answer.trim();
  } finally {
    rl.close();
  }
}

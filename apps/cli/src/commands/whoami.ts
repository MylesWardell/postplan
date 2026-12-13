import type { Command } from "commander";

import { createApiClient, currentAccount } from "../api";
import { readAuth } from "../state";
import { apiUrlOption, type ApiUrlOptions } from "./options";

export function registerWhoamiCommand(program: Command): void {
  program
    .command("whoami")
    .description("Check the configured Postplan credentials.")
    .addOption(apiUrlOption())
    .action(async (options: ApiUrlOptions) => {
      const connection = readAuth(options.apiUrl);
      const account = await currentAccount(createApiClient(connection));
      console.log(`Server: ${connection.apiUrl}`);
      console.log(`Account: ${account.accountName} (${account.accountId})`);
      console.log(`API key: ${account.apiKeyName} (${account.apiKeyId})`);
    });
}

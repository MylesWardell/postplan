import { createORPCClient } from "@orpc/client";
import { RequestCompressionLinkPlugin } from "@orpc/client/plugins";
import { RequestValidationLinkPlugin } from "@orpc/contract/plugins";
import { OpenAPILink } from "@orpc/openapi/fetch";

import { account, contract, type ApiClient } from "@postplan/api";

import { CliError } from "./errors";
import { VERSION } from "./version";

export interface ApiConnection {
  apiUrl: string;
  apiKey: string;
}

/**
 * Typed client for the Postplan HTTP API, derived from the shared oRPC contract.
 * Inputs are validated against the contract before any request is sent.
 */
export function createApiClient({ apiUrl, apiKey }: ApiConnection): ApiClient {
  const link = new OpenAPILink(contract, {
    origin: apiUrl,
    url: "/api",
    // A 307 or 308 could otherwise forward the HTML and Git metadata to another origin.
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
    headers: {
      "User-Agent": `postplan/${VERSION}`,
      authorization: `Bearer ${apiKey}`,
    },
    plugins: [new RequestValidationLinkPlugin(contract), new RequestCompressionLinkPlugin()],
  });

  return createORPCClient(link);
}

export async function currentAccount(client: ApiClient) {
  const result = account.safeParse(await client.account.me());
  if (!result.success || !result.data.accountId.trim()) {
    throw new CliError("Could not verify the Postplan account. Check the selected API origin.");
  }
  return result.data;
}

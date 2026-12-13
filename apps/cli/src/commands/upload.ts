import fs from "node:fs";
import path from "node:path";

import { isDefinedError, safe } from "@orpc/client";
import type { Command } from "commander";

import { uploadOutput } from "@postplan/api";

import { createApiClient, currentAccount } from "../api";
import { CliError } from "../errors";
import { collectCiMetadata, collectGitMetadata, sha256 } from "../metadata";
import { draftBinding, readAuth } from "../state";
import { VERSION } from "../version";
import { apiUrlOption, type ApiUrlOptions } from "./options";

interface UploadOptions extends ApiUrlOptions {
  draft?: string;
  new?: boolean;
  description?: string;
}

export function registerUploadCommand(program: Command): void {
  program
    .command("upload")
    .description("Upload or update an HTML draft.")
    .argument("<file>", "HTML file path")
    .option("--draft <draft-id>", "Update a specific draft")
    .option("--new", "Always create a new draft")
    .option("--description <text>", "Set a short description for the draft")
    .addOption(apiUrlOption())
    .action(upload);
}

async function upload(file: string, options: UploadOptions): Promise<void> {
  if (options.draft !== undefined && (options.new || !options.draft.trim())) {
    throw new CliError("Choose either --draft <id> or --new.");
  }
  const resolvedFile = path.resolve(file);
  if (!fs.existsSync(resolvedFile)) {
    throw new CliError(`File does not exist: ${resolvedFile}`);
  }

  const connection = readAuth(options.apiUrl);
  const client = createApiClient(connection);
  const { accountId } = await currentAccount(client);
  const binding = draftBinding(connection.apiUrl, accountId, resolvedFile);
  const draftId = options.new ? undefined : (options.draft ?? binding.find());
  const html = fs.readFileSync(resolvedFile, "utf8");

  const [error, result] = await safe(
    client.drafts.upload({
      html,
      filename: path.basename(resolvedFile),
      draftId,
      description: options.description,
      metadata: {
        ...collectGitMetadata(path.dirname(resolvedFile)),
        ...collectCiMetadata(),
        cliVersion: VERSION,
        fileSha256: sha256(html),
      },
    }),
  );

  if (error) {
    if (isDefinedError(error) && error.code === "UNPROCESSABLE_CONTENT") {
      const details = error.data.errors.map((message) => `- ${message}`);
      throw new CliError([error.message, ...details].join("\n"));
    }
    if (isDefinedError(error) && error.code === "NOT_FOUND") {
      throw new CliError(
        `${error.message} Check postplan list or use --new to create a separate draft.`,
      );
    }
    if (isDefinedError(error) && error.code !== "INTERNAL_SERVER_ERROR") {
      throw error;
    }
    throw uncertainUpload(error instanceof Error ? error.message : "Request failed.");
  }

  const receipt = uploadOutput.safeParse(result);
  if (!receipt.success || !receipt.data.body.draftId.trim()) {
    throw uncertainUpload("Invalid upload receipt.");
  }
  const { body } = receipt.data;
  const disabledWarning = "Public access is disabled.";
  const disabled = body.disabled ?? body.warnings.includes(disabledWarning);
  console.log(`Saved v${body.versionNumber}.${disabled ? ` ${disabledWarning}` : ""}`);
  console.log(`Draft ID: ${body.draftId}`);
  if (typeof body.expiresAt === "number") {
    console.log(`Expires: ${new Date(body.expiresAt).toJSON() ?? "unknown"}`);
  }
  if (!disabled) {
    console.log(`URL: ${body.publicUrl}`);
    console.log(`Raw HTML: ${body.rawUrl}`);
    console.log(`Version: ${body.versionNumber}`);
    console.log(`Version URL: ${body.rawUrl.replace(/\/raw$/, "")}/v/${body.versionNumber}/raw`);
  }

  for (const warning of body.warnings) {
    if (!disabled || warning !== disabledWarning) {
      console.warn(`Warning: ${warning}`);
    }
  }
  try {
    binding.save(body.draftId);
  } catch {
    throw new CliError(
      `Upload succeeded, but the local mapping was not saved. Check ~/.postplan permissions. Do not retry. For the next revision, use --draft ${body.draftId}.`,
    );
  }
}

function uncertainUpload(message: string): CliError {
  return new CliError(
    `${message} Upload outcome unknown. Check postplan list before retrying. Use --draft <id> for the next revision.`,
  );
}

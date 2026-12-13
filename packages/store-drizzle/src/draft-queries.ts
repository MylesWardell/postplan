import { createHash, randomUUID } from "node:crypto";

import { ORPCError } from "@orpc/server";
import { and, desc, eq, isNull, max, sql } from "drizzle-orm";
import { customAlphabet } from "nanoid";

import { requireUploadAuth } from "@postplan/store";
import type { DraftUpdates, UploadContext, UploadInput } from "@postplan/store";
import type { DraftStatus } from "@postplan/store";
import type { UrlContext } from "@postplan/store";
import { validateHtml } from "@postplan/store/html-policy";
import { draftUrlBuilder, getDraftPublicUrl, getDraftRawUrl } from "@postplan/store/public-url";
import { cleanText } from "@postplan/store/text";

import { prepared, statement } from "./database";
import type { Database } from "./database";
import { drafts, draftVersions, pendingUploads, uploadEvents } from "./schema";

const newDraftId = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 12);

const clock = sql`cast(unixepoch('subsec') * 1000 as integer)`;
const available = (db: Database) =>
  and(
    isNull(drafts.deletedAt),
    db.retentionDays === undefined
      ? undefined
      : sql`(${drafts.expiresAt} = 0 or ${drafts.expiresAt} > ${clock})`,
  );

const urls = (draftId: string, context: UrlContext) => ({
  publicUrl: getDraftPublicUrl({ draftId, ...context }),
  rawUrl: getDraftRawUrl({ draftId, ...context }),
});

// A correlated count uses the draft_id index instead of grouping every account's versions.
const versionCount = sql<number>`(select count(*) from ${draftVersions} where ${draftVersions.draftId} = ${drafts.id})`;
const accountDraftsQuery = prepared((db) =>
  db
    .select({
      draft: {
        id: drafts.id,
        title: drafts.title,
        titleOverridden: drafts.titleOverridden,
        expiresAt: drafts.expiresAt,
        description: drafts.description,
        repoOrg: drafts.repoOrg,
        repoName: drafts.repoName,
        repoHost: drafts.repoHost,
        createdAt: drafts.createdAt,
        updatedAt: drafts.updatedAt,
        disabledAt: drafts.disabledAt,
      },
      latest: { number: draftVersions.versionNumber, date: draftVersions.createdAt },
      count: versionCount,
    })
    .from(drafts)
    .leftJoin(draftVersions, eq(draftVersions.id, drafts.currentVersionId))
    .where(
      and(
        eq(drafts.accountId, sql.placeholder("accountId")),
        available(db),
        sql`(${sql.placeholder("status")} <> 'published' or ${drafts.disabledAt} is null)`,
        sql`(${sql.placeholder("status")} <> 'disabled' or ${drafts.disabledAt} is not null)`,
        sql`(${sql.placeholder("q")} = '' or instr(lower(${drafts.title} || ' ' || coalesce(${drafts.description}, '') || ' ' || coalesce(${drafts.repoName}, '')), lower(${sql.placeholder("q")})) > 0)`,
        sql`(${sql.placeholder("afterUpdatedAt")} is null or ${drafts.updatedAt} < ${sql.placeholder("afterUpdatedAt")} or (${drafts.updatedAt} = ${sql.placeholder("afterUpdatedAt")} and ${drafts.id} < ${sql.placeholder("afterDraftId")}))`,
      ),
    )
    .orderBy(desc(drafts.updatedAt), desc(drafts.id))
    .limit(sql.placeholder("limit"))
    .prepare(),
);

export async function listAccountDrafts(
  db: Database,
  input: {
    accountId: string;
    context: UrlContext;
    limit: number;
    after?: { updatedAt: Date; draftId: string } | undefined;
    q?: string | undefined;
    status: DraftStatus;
  },
) {
  const rows = await accountDraftsQuery(db).all({
    accountId: input.accountId,
    status: input.status,
    q: input.q ?? "",
    afterUpdatedAt: input.after?.updatedAt.getTime() ?? null,
    afterDraftId: input.after?.draftId ?? "",
    limit: input.limit + 1,
  });
  const urls = draftUrlBuilder(input.context);
  return {
    hasMore: rows.length > input.limit,
    drafts: rows.slice(0, input.limit).map(({ draft, latest, count: versions }) => ({
      draftId: draft.id,
      title: draft.title,
      titleOverridden: draft.titleOverridden,
      expiresAt: draft.expiresAt || null,
      description: draft.description,
      repoOrg: draft.repoOrg,
      repoName: draft.repoName,
      repoHost: draft.repoHost,
      latestVersionNumber: latest?.number ?? null,
      latestVersionAt: latest?.date ?? null,
      versionCount: versions ?? 0,
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt,
      disabled: Boolean(draft.disabledAt),
      ...urls(draft.id),
    })),
  };
}

const accountTotalsQuery = prepared((db) =>
  db
    .select({
      drafts: sql<number>`count(*)`,
      published: sql<number>`coalesce(sum(${drafts.disabledAt} is null), 0)`,
      versions: sql<number>`coalesce(sum(${versionCount}), 0)`,
    })
    .from(drafts)
    .where(and(eq(drafts.accountId, sql.placeholder("accountId")), available(db)))
    .prepare(),
);

export async function getAccountDraftTotals(db: Database, accountId: string) {
  const totals = await accountTotalsQuery(db).get({ accountId });
  return {
    drafts: Number(totals?.drafts ?? 0),
    published: Number(totals?.published ?? 0),
    versions: Number(totals?.versions ?? 0),
  };
}
export type AccountDraft = Awaited<ReturnType<typeof listAccountDrafts>>["drafts"][number];

const ownedDraftQuery = prepared((db) =>
  db
    .select()
    .from(drafts)
    .where(
      and(
        eq(drafts.id, sql.placeholder("draftId")),
        eq(drafts.accountId, sql.placeholder("accountId")),
        available(db),
      ),
    )
    .limit(1)
    .prepare(),
);
const draftVersionsQuery = prepared((db) =>
  db
    .select({
      id: draftVersions.id,
      versionNumber: draftVersions.versionNumber,
      createdAt: draftVersions.createdAt,
      gitBranch: draftVersions.gitBranch,
      gitCommitSha: draftVersions.gitCommitSha,
      gitCommitSubject: draftVersions.gitCommitSubject,
      gitDirty: draftVersions.gitDirty,
      fileSize: draftVersions.fileSize,
    })
    .from(draftVersions)
    .where(eq(draftVersions.draftId, sql.placeholder("draftId")))
    .orderBy(desc(draftVersions.versionNumber))
    .prepare(),
);

export async function getAccountDraftWithVersions(
  db: Database,
  accountId: string,
  draftId: string,
  context: UrlContext,
) {
  const draft = await ownedDraftQuery(db).get({ draftId, accountId });
  if (!draft) {
    return null;
  }
  const versions = await draftVersionsQuery(db).all({ draftId });
  return {
    draft: {
      draftId,
      title: draft.title,
      titleOverridden: draft.titleOverridden,
      expiresAt: draft.expiresAt || null,
      description: draft.description,
      disabled: Boolean(draft.disabledAt),
      ...urls(draftId, context),
    },
    versions,
  };
}
export type AccountDraftDetail = NonNullable<
  Awaited<ReturnType<typeof getAccountDraftWithVersions>>
>;

const publicVersionQuery = (version: "current" | "numbered") =>
  prepared((db) =>
    db
      .select({ draft: drafts, version: draftVersions })
      .from(drafts)
      .innerJoin(
        draftVersions,
        and(
          eq(draftVersions.draftId, drafts.id),
          version === "current"
            ? eq(draftVersions.id, drafts.currentVersionId)
            : eq(draftVersions.versionNumber, sql.placeholder("versionNumber")),
        ),
      )
      .where(
        and(eq(drafts.id, sql.placeholder("draftId")), available(db), isNull(drafts.disabledAt)),
      )
      .limit(1)
      .prepare(),
  );
const currentPublicVersionQuery = publicVersionQuery("current");
const numberedPublicVersionQuery = publicVersionQuery("numbered");

export async function findPublicDraftVersion(
  db: Database,
  draftId: string,
  versionNumber?: number,
) {
  const row =
    versionNumber === undefined
      ? await currentPublicVersionQuery(db).get({ draftId })
      : await numberedPublicVersionQuery(db).get({ draftId, versionNumber });
  return row ?? { draft: null, version: null };
}

export async function updateOwnedDraft(
  db: Database,
  accountId: string,
  draftId: string,
  values: DraftUpdates,
) {
  const { useDocumentTitle, title, ...changes } = values;
  const [draft] = await db
    .update(drafts)
    .set({
      ...changes,
      ...(useDocumentTitle
        ? {
            title: sql`coalesce(${drafts.documentTitle}, ${drafts.title})`,
            titleOverridden: false,
          }
        : title !== undefined
          ? {
              title,
              documentTitle: sql`coalesce(${drafts.documentTitle}, ${drafts.title})`,
              titleOverridden: true,
            }
          : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(drafts.id, draftId), eq(drafts.accountId, accountId), available(db)))
    .returning({ id: drafts.id });
  if (!draft) {
    throw new ORPCError("NOT_FOUND", { message: "Draft not found." });
  }
  return { ok: true as const };
}

const ownedDraftIdQuery = prepared((db) =>
  db
    .select({ id: drafts.id })
    .from(drafts)
    .where(
      and(
        eq(drafts.id, sql.placeholder("draftId")),
        eq(drafts.accountId, sql.placeholder("accountId")),
        available(db),
      ),
    )
    .prepare(),
);
export async function uploadDraft(db: Database, ctx: UploadContext, input: UploadInput) {
  const auth = requireUploadAuth(ctx.apiKey);
  const validation = validateHtml(input.html, { maxBytes: ctx.maxHtmlBytes });
  if (!validation.ok || typeof input.html !== "string") {
    return { ok: false as const, errors: validation.errors, warnings: validation.warnings };
  }
  const html = input.html;
  const metadata = input.metadata ?? {};
  const draftId = input.draftId ?? newDraftId();
  if (input.draftId && !(await ownedDraftIdQuery(db).get({ draftId, accountId: auth.accountId }))) {
    throw new ORPCError("NOT_FOUND", { message: "Draft not found." });
  }
  const versionId = randomUUID();
  const objectKey = `drafts/${draftId}/versions/${versionId}.html`;
  // External object storage completes before the atomic metadata write.
  // A failed or uncertain PUT leaves a bounded publication lease for reconciliation.
  await db.insert(pendingUploads).values({ objectKey, leaseUntil: sql`${clock} + 300000` });
  await ctx.putHtml(objectKey, html);
  const owned = and(eq(drafts.id, draftId), eq(drafts.accountId, auth.accountId), available(db));
  const title = validation.title || cleanText(input.filename) || "Untitled Draft";
  const days = db.retentionDays ?? 0;
  const statements = [];
  if (!input.draftId) {
    statements.push(
      statement(
        db.insert(drafts).values({
          id: draftId,
          accountId: auth.accountId,
          title,
          documentTitle: title,
          expiresAt: 0,
          description: cleanText(input.description, 1000),
          repoOrg: cleanText(metadata.repoOrg),
          repoName: cleanText(metadata.repoName),
          repoHost: cleanText(metadata.repoHost),
        }),
      ),
    );
  }
  statements.push(
    statement(
      db
        .update(drafts)
        .set({
          currentVersionId: versionId,
          title: sql`case when ${drafts.titleOverridden} then ${drafts.title} else coalesce(${validation.title}, ${drafts.title}) end`,
          documentTitle: sql`coalesce(${validation.title}, ${drafts.documentTitle}, ${drafts.title})`,
          updatedAt: clock,
          expiresAt: days ? sql`${clock} + ${days * 86_400_000}` : 0,
          description: sql`coalesce(${cleanText(input.description, 1000)}, ${drafts.description})`,
          repoOrg: sql`coalesce(${cleanText(metadata.repoOrg)}, ${drafts.repoOrg})`,
          repoName: sql`coalesce(${cleanText(metadata.repoName)}, ${drafts.repoName})`,
          repoHost: sql`coalesce(${cleanText(metadata.repoHost)}, ${drafts.repoHost})`,
        })
        .where(owned),
    ),
  );
  // A missing owner/deleted draft produces NULL, violating NOT NULL and rolling
  // back the whole batch. Version allocation happens inside the same transaction.
  statements.push(
    statement(
      db.insert(draftVersions).values({
        id: versionId,
        draftId: sql`(select id from drafts where id = ${draftId} and current_version_id = ${versionId})`,
        createdAt: sql`(select updated_at from drafts where id = ${draftId})`,
        versionNumber: sql`coalesce((${db
          .select({ n: max(draftVersions.versionNumber) })
          .from(draftVersions)
          .where(eq(draftVersions.draftId, draftId))}), 0) + 1`,
        objectKey: sql`(select object_key from pending_uploads where object_key = ${objectKey} and lease_until > ${clock})`,
        contentHash: createHash("sha256").update(html).digest("hex"),
        fileSize: Buffer.byteLength(html, "utf8"),
        createdByApiKeyId: auth.id,
        sourceIp: ctx.sourceIp,
        userAgent: ctx.userAgent,
        requestId: ctx.requestId,
        cliVersion: cleanText(metadata.cliVersion),
        gitBranch: cleanText(metadata.gitBranch),
        gitCommitSha: cleanText(metadata.gitCommitSha),
        gitCommitSubject: cleanText(metadata.gitCommitSubject),
        gitDirty: typeof metadata.gitDirty === "boolean" ? metadata.gitDirty : null,
        originalFilename: cleanText(input.filename),
        hasInlineScript: validation.stats.hasInlineScript,
        externalImageHosts: validation.stats.externalImageHosts,
        ciRunUrl: cleanText(metadata.ciRunUrl),
        ciActor: cleanText(metadata.ciActor),
      }),
    ),
  );
  statements.push(
    statement(
      db.insert(uploadEvents).values({
        id: randomUUID(),
        draftId,
        draftVersionId: versionId,
        apiKeyId: auth.id,
        eventType: input.draftId ? "draft.updated" : "draft.created",
        sourceIp: ctx.sourceIp,
        userAgent: ctx.userAgent,
        metadataJson: metadata,
      }),
    ),
  );
  statements.push(
    statement(db.delete(pendingUploads).where(eq(pendingUploads.objectKey, objectKey))),
  );
  let receipt;
  try {
    receipt = await db.atomic(
      statements,
      statement(sql`
      select v.version_number, d.title, d.disabled_at, d.expires_at
      from draft_versions v join drafts d on d.id = v.draft_id where v.id = ${versionId}
    `),
    );
  } catch (error) {
    if (
      input.draftId &&
      !(await ownedDraftIdQuery(db).get({ draftId, accountId: auth.accountId }))
    ) {
      throw new ORPCError("NOT_FOUND", { message: "Draft not found." });
    }
    throw error;
  }
  if (!receipt || typeof receipt.title !== "string" || typeof receipt.version_number !== "number") {
    throw new Error("Draft missing after atomic upload");
  }
  const disabled = receipt.disabled_at != null;
  return {
    ok: true as const,
    draftId,
    versionId,
    versionNumber: receipt.version_number,
    title: receipt.title,
    disabled,
    expiresAt:
      typeof receipt.expires_at === "number" && receipt.expires_at > 0 ? receipt.expires_at : null,
    requestId: ctx.requestId,
    ...urls(draftId, ctx),
    warnings: disabled
      ? [...validation.warnings, "Public access is disabled."]
      : validation.warnings,
  };
}

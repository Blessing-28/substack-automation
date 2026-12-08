/**
 * Milestone 4: Cloud Scheduling for Substack Automation
 *
 * This file adds a declarative scheduled Trigger.dev task that:
 *  - Runs every 4 hours in Africa/Lagos time (6 checks per day)
 *  - Finds all Notion source pages with Status = "Ready"
 *  - Skips any source that already has a matching draft (duplicate protection)
 *  - Enforces a hard limit of 2 new Notion drafts per Lagos calendar day
 *  - Calls the existing generateDraftFromNotion function for each eligible source
 *
 * Nothing in this file modifies existing files or deletes Notion data.
 */

import { schedules, logger } from "@trigger.dev/sdk";
import { Client } from "@notionhq/client";
import {
  findSubstackDatabase,
  isDraftTitleMatch,
  normalizeTitle,
  ReadNotionPayload,
} from "./notion";
import { generateDraftFromNotion } from "./generateDraft";

// ─── Constants ───────────────────────────────────────────────────────────────

const DAILY_DRAFT_LIMIT = 2;
const LAGOS_TIMEZONE = "Africa/Lagos";
/** Title prefix used by saveDraftToNotion in notion.ts */
const DRAFT_TITLE_PREFIX = "Draft \u2014 "; // "Draft — "

// ─── Types ────────────────────────────────────────────────────────────────────

interface NotionPageRow {
  id: string;
  created_time?: string;
  properties?: Record<string, unknown>;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Return Notion client from env — mirrors the pattern used in notion.ts */
function getNotionClient(): Client {
  const token = process.env.NOTION_TOKEN;
  if (!token) {
    throw new Error(
      "Missing NOTION_TOKEN environment variable. Please make sure it is defined in your .env file."
    );
  }
  return new Client({ auth: token });
}

/** Extract plain text from a Notion rich-text array — mirrors notion.ts */
function extractRichText(richTextArray: unknown): string {
  if (!Array.isArray(richTextArray)) return "";
  return richTextArray
    .map((item: { plain_text?: string }) => item.plain_text || "")
    .join("");
}

/** Extract the title of a Notion page — mirrors notion.ts */
function getPageTitle(page: { properties?: Record<string, unknown> }): string {
  const props = page.properties || {};
  for (const prop of Object.values(props) as Array<{
    type?: string;
    title?: unknown[];
  }>[]) {
    const p = prop as { type?: string; title?: unknown[] };
    if (p?.type === "title" && Array.isArray(p.title)) {
      const title = extractRichText(p.title);
      if (title) return title;
    }
  }
  return "Untitled";
}

/**
 * Return true if this Notion page row has Status = "Ready".
 * Mirrors the isReadyPage logic in notion.ts but is self-contained here
 * so we don't have to export that private helper.
 */
function isReadyPage(page: { properties?: Record<string, unknown> }): boolean {
  const props = page.properties || {};

  for (const [key, value] of Object.entries(props)) {
    if (key.toLowerCase() === "status") {
      const p = value as {
        status?: { name?: string };
        select?: { name?: string };
        rich_text?: unknown[];
      };
      const statusName =
        p.status?.name || p.select?.name || extractRichText(p.rich_text);
      if (statusName?.trim().toLowerCase() === "ready") {
        return true;
      }
    }
  }

  // Fallback: any select / status property with value "Ready"
  for (const value of Object.values(props)) {
    const p = value as {
      status?: { name?: string };
      select?: { name?: string };
    };
    if (
      p.status?.name?.trim().toLowerCase() === "ready" ||
      p.select?.name?.trim().toLowerCase() === "ready"
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Paginated query of all rows in the database.
 * Uses the Notion databases.query endpoint with pagination to avoid
 * silently dropping pages beyond the first 100 results.
 */
async function queryAllDatabaseRows(
  notion: Client,
  databaseId: string
): Promise<NotionPageRow[]> {
  const results: NotionPageRow[] = [];
  type QueryResponse = {
    results: unknown[];
    has_more: boolean;
    next_cursor: string | null;
  };
  type QueryMethod = (args: Record<string, unknown>) => Promise<QueryResponse>;
  const notionApi = notion as unknown as {
    dataSources?: { query?: QueryMethod };
    databases?: { query?: QueryMethod };
  };

  // Match the compatibility logic already used by queryDatabaseRows() in
  // notion.ts. Notion SDK v5 exposes dataSources.query; older interfaces may
  // expose databases.query. Calling only databases.query can fail at runtime.
  const dataSourcesApi = notionApi.dataSources;
  const databasesApi = notionApi.databases;
  const useDataSourceQuery = typeof dataSourcesApi?.query === "function";

  if (!useDataSourceQuery && typeof databasesApi?.query !== "function") {
    throw new Error(
      "Unable to query Notion: neither dataSources.query nor databases.query is available on this client."
    );
  }

  let cursor: string | undefined;
  do {
    const queryArgs: Record<string, unknown> = {
      start_cursor: cursor,
      page_size: 100,
    };

    if (useDataSourceQuery) {
      queryArgs.data_source_id = databaseId;
    } else {
      queryArgs.database_id = databaseId;
    }

    const response = useDataSourceQuery
      ? await dataSourcesApi!.query!(queryArgs)
      : await databasesApi!.query!(queryArgs);

    for (const page of response.results) {
      results.push(page as unknown as NotionPageRow);
    }

    cursor = response.has_more && response.next_cursor
      ? response.next_cursor
      : undefined;
  } while (cursor);

  return results;
}

/**
 * Return today's Lagos calendar date string in "YYYY-MM-DD" format.
 * Uses Intl.DateTimeFormat so it works correctly in the Trigger.dev Cloud
 * Node.js runtime without any external library.
 */
function getLagosDateString(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: LAGOS_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((p) => p.type === "year")?.value ?? "";
  const month = parts.find((p) => p.type === "month")?.value ?? "";
  const day = parts.find((p) => p.type === "day")?.value ?? "";
  return `${year}-${month}-${day}`;
}

/**
 * Count how many draft pages were created today in Lagos time.
 *
 * A page counts as a draft for today if:
 *  1. Its title starts with the draft prefix ("Draft — ") using isDraftTitleMatch, AND
 *  2. Its created_time (UTC ISO string from Notion) maps to today in Africa/Lagos.
 *
 * This uses existing Notion page metadata only — no new database properties needed.
 */
function countTodaysDrafts(
  allRows: NotionPageRow[],
  lagosToday: string
): number {
  let count = 0;

  for (const row of allRows) {
    const title = getPageTitle(row);
    // Cheap pre-check: does the title contain "draft" before calling isDraftTitleMatch?
    if (!normalizeTitle(title).includes("draft")) continue;

    // Use the existing prefix-aware matcher with a synthetic source title derived
    // by stripping the "Draft — " prefix from this candidate title.
    // We pass the candidate as the first arg and the stripped form as the second.
    // isDraftTitleMatch(candidate, original) returns true when candidate looks like
    // "Draft — {original}". So we check isDraftTitleMatch(title, anyNonEmptyString)
    // which always tests whether the candidate carries a draft prefix.
    // A simpler equivalent: just check the prefix directly here.
    const norm = normalizeTitle(title);
    const hasDraftPrefix = /^(?:\[\s*draft\s*\]|draft)\s*[:\-]?\s*/.test(norm);
    if (!hasDraftPrefix) continue;

    // Check created_time is today in Lagos timezone
    if (!row.created_time) continue;
    const createdDate = getLagosDateString(new Date(row.created_time));
    if (createdDate === lagosToday) {
      count++;
    }
  }

  return count;
}

// ─── Scheduled Task ──────────────────────────────────────────────────────────

export const scheduledDraftCheckTask = schedules.task({
  id: "scheduled-draft-check",

  // Declarative schedule: every 4 hours in Africa/Lagos timezone.
  // Trigger.dev Cloud will register and own this schedule; no dashboard
  // schedule needs to be created separately.
  cron: {
    pattern: "0 */4 * * *",
    timezone: LAGOS_TIMEZONE,
  },

  // Each run is allowed up to 5 minutes (same as the project default).
  maxDuration: 300,

  run: async () => {
    const lagosToday = getLagosDateString();
    logger.info("Scheduled draft check started", {
      lagosDate: lagosToday,
      dailyLimit: DAILY_DRAFT_LIMIT,
    });

    // ── 1. Connect to Notion and resolve the database ──────────────────────
    const notion = getNotionClient();
    const databaseEnvId = process.env.NOTION_DATABASE_ID;

    const { queryId: databaseId } = await findSubstackDatabase(
      notion,
      undefined,
      databaseEnvId
    );

    logger.info("Resolved Notion database", { databaseId });

    // ── 2. Fetch all rows with a single paginated query ────────────────────
    const allRows = await queryAllDatabaseRows(notion, databaseId);
    logger.info(`Fetched ${allRows.length} total rows from database`);

    // ── 3. Count today's drafts before processing anything ────────────────
    const draftsCreatedToday = countTodaysDrafts(allRows, lagosToday);
    logger.info(
      `Drafts already created today (Lagos): ${draftsCreatedToday} / ${DAILY_DRAFT_LIMIT}`
    );

    if (draftsCreatedToday >= DAILY_DRAFT_LIMIT) {
      logger.info(
        `Daily draft limit of ${DAILY_DRAFT_LIMIT} already reached for ${lagosToday}. Skipping all generation.`
      );
      return {
        skippedReason: "daily_limit_reached",
        lagosDate: lagosToday,
        draftsCreatedToday,
        dailyLimit: DAILY_DRAFT_LIMIT,
      };
    }

    // ── 4. Find all Ready source pages ───────────────────────────────────
    const readyPages = allRows.filter(isReadyPage);
    logger.info(`Found ${readyPages.length} page(s) with Status = "Ready"`);

    if (readyPages.length === 0) {
      logger.info('No pages with Status = "Ready" found. Nothing to process.');
      return {
        skippedReason: "no_ready_pages",
        lagosDate: lagosToday,
        draftsCreatedToday,
        dailyLimit: DAILY_DRAFT_LIMIT,
      };
    }

    // ── 5. Pre-compute the set of source titles that already have a draft ──
    // We collect all draft-prefixed titles once upfront so we can check
    // each source without an extra Notion API call per source.
    const existingDraftTitles: string[] = allRows
      .map((row) => getPageTitle(row))
      .filter((t) => {
        const norm = normalizeTitle(t);
        return /^(?:\[\s*draft\s*\]|draft)\s*[:\-]?\s*/.test(norm);
      });

    // ── 6. Process each Ready page up to the remaining daily budget ────────
    const remainingSlots = DAILY_DRAFT_LIMIT - draftsCreatedToday;
    let slotsUsed = 0;

    const results: Array<{
      sourcePageId: string;
      sourceTitle: string;
      outcome: string;
      draftPageId?: string;
      error?: string;
    }> = [];

    for (const sourcePage of readyPages) {
      if (slotsUsed >= remainingSlots) {
        logger.info(
          `Daily limit reached after processing ${slotsUsed} source(s). Stopping.`
        );
        break;
      }

      const sourceTitle = getPageTitle(sourcePage);
      const sourcePageId = sourcePage.id;

      // ── 6a. Duplicate check using existing isDraftTitleMatch ─────────────
      const alreadyHasDraft = existingDraftTitles.some((draftTitle) =>
        isDraftTitleMatch(draftTitle, sourceTitle)
      );

      if (alreadyHasDraft) {
        logger.info(
          `Source "${sourceTitle}" already has a draft — skipping without Gemini call`,
          { sourcePageId }
        );
        results.push({
          sourcePageId,
          sourceTitle,
          outcome: "skipped_duplicate",
        });
        continue; // Do NOT consume a draft slot for an already-existing draft
      }

      // ── 6b. Generate a new draft via the existing pipeline ───────────────
      logger.info(
        `Processing source page "${sourceTitle}" (slot ${slotsUsed + 1} of ${remainingSlots})`,
        { sourcePageId }
      );

      const payload: ReadNotionPayload & { sourcePageId?: string } = {
        databaseId,
        sourcePageId,
      };

      try {
        const result = await generateDraftFromNotion(payload);

        if (result.draftAlreadyExists) {
          // The inner duplicate check in generateDraftFromNotion caught it —
          // do NOT count this against the daily slot budget.
          logger.info(
            `Inner duplicate check caught existing draft for "${sourceTitle}" — slot not consumed`,
            { sourcePageId }
          );
          results.push({
            sourcePageId,
            sourceTitle,
            outcome: "skipped_duplicate_inner",
            draftPageId: result.draftPageId,
          });
          continue;
        }

        if (result.success && result.draftSaved) {
          slotsUsed++;
          logger.info(
            `Draft created for "${sourceTitle}" (daily total: ${draftsCreatedToday + slotsUsed})`,
            { sourcePageId, draftPageId: result.draftPageId }
          );
          results.push({
            sourcePageId,
            sourceTitle,
            outcome: "draft_created",
            draftPageId: result.draftPageId,
          });
        } else {
          logger.warn(
            `generateDraftFromNotion returned non-success for "${sourceTitle}"`,
            { sourcePageId, message: result.message }
          );
          results.push({
            sourcePageId,
            sourceTitle,
            outcome: "failed",
            error: result.message,
          });
          // Do not consume a slot for a failed generation
        }
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.error(`Error processing source "${sourceTitle}"`, {
          sourcePageId,
          error: errorMsg,
        });
        results.push({
          sourcePageId,
          sourceTitle,
          outcome: "error",
          error: errorMsg,
        });
        // Continue with the next source page — one failure does not block others
      }
    }

    const summary = {
      lagosDate: lagosToday,
      dailyLimit: DAILY_DRAFT_LIMIT,
      draftsCreatedBeforeRun: draftsCreatedToday,
      draftsCreatedThisRun: slotsUsed,
      totalDraftsToday: draftsCreatedToday + slotsUsed,
      readyPagesFound: readyPages.length,
      results,
    };

    logger.info("Scheduled draft check complete", summary);
    return summary;
  },
});

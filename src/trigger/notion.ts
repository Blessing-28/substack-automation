import { task, logger } from "@trigger.dev/sdk";
import { Client } from "@notionhq/client";

// Helper: initialize Notion client securely using process.env
function getNotionClient(): Client {
  const token = process.env.NOTION_TOKEN;
  if (!token) {
    throw new Error(
      "Missing NOTION_TOKEN environment variable. Please make sure it is defined in your .env file."
    );
  }
  return new Client({ auth: token });
}

// Helper: extract plain text from Notion rich text arrays
function extractRichText(richTextArray: unknown): string {
  if (!Array.isArray(richTextArray)) return "";
  return richTextArray
    .map((item: { plain_text?: string }) => item.plain_text || "")
    .join("");
}

// Helper: extract page title safely
function getPageTitle(page: { properties?: Record<string, unknown> }): string {
  const props = page.properties || {};
  for (const prop of Object.values(props) as Array<{ type?: string; title?: unknown[] }>) {
    if (prop?.type === "title" && Array.isArray(prop.title)) {
      const title = extractRichText(prop.title);
      if (title) return title;
    }
  }
  return "Untitled";
}

// Helper: check if a page matches Status = "Ready"
function isReadyPage(page: { properties?: Record<string, unknown> }): boolean {
  const props = page.properties || {};

  // Check 1: Dedicated property named "Status" or "status"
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

  // Check 2: Row where Title is "Status" and Content / Select property is "Ready"
  const title = getPageTitle(page);
  if (title.toLowerCase() === "status") {
    for (const value of Object.values(props)) {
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

  // Check 3: Any select or status property with value "Ready"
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

// Helper: read text content from block children inside a Notion page
async function getPageContentText(notion: Client, blockId: string): Promise<string> {
  const textLines: string[] = [];
  let cursor: string | undefined = undefined;

  do {
    const response = await notion.blocks.children.list({
      block_id: blockId,
      start_cursor: cursor,
      page_size: 100,
    });

    for (const block of response.results as Array<Record<string, unknown>>) {
      const type = block.type as string;
      const blockData = block[type] as { rich_text?: unknown[] } | undefined;
      if (blockData?.rich_text) {
        const text = extractRichText(blockData.rich_text);
        if (text) {
          textLines.push(text);
        }
      }
    }

    cursor = response.has_more && response.next_cursor ? response.next_cursor : undefined;
  } while (cursor);

  return textLines.join("\n");
}

// Helper: extract simple string value from any property by name
function getPropertyValue(page: { properties?: Record<string, unknown> }, propertyName: string): string {
  const props = page.properties || {};
  for (const [key, value] of Object.entries(props)) {
    if (key.toLowerCase() === propertyName.toLowerCase()) {
      const p = value as {
        type?: string;
        select?: { name?: string };
        status?: { name?: string };
        rich_text?: unknown[];
        title?: unknown[];
        url?: string;
      };
      if (p.select?.name) return p.select.name;
      if (p.status?.name) return p.status.name;
      if (p.url) return p.url;
      if (p.rich_text) return extractRichText(p.rich_text);
      if (p.title) return extractRichText(p.title);
    }
  }
  return "";
}

// Helper: resolve Substack database/data source and parent database ID
export async function findSubstackDatabase(
  notion: Client,
  targetDbName?: string,
  preferredId?: string
): Promise<{ queryId: string; pageParentId: string; title: string }> {
  const envDbId = preferredId || process.env.NOTION_DATABASE_ID;
  if (envDbId) {
    return { queryId: envDbId, pageParentId: envDbId, title: "Database (from ID)" };
  }

  const searchResults = await notion.search({});
  const matches = (searchResults.results as Array<{
    id: string;
    object: string;
    title?: Array<{ plain_text?: string }>;
    parent?: { type?: string; database_id?: string };
  }>).filter(
    (item) => item.object === "data_source" || item.object === "database"
  );

  let foundDb = matches.find((item) => {
    const title = extractRichText(item.title) || item.title?.[0]?.plain_text || "";
    if (targetDbName) {
      return title.toLowerCase().includes(targetDbName.toLowerCase());
    }
    return (
      title.toLowerCase().includes("substack content") ||
      title.toLowerCase().includes("substack automation") ||
      title.toLowerCase().includes("substack")
    );
  });

  if (!foundDb && matches.length > 0) {
    foundDb = matches[0];
  }

  if (!foundDb) {
    throw new Error(
      `Could not find a Notion database matching "${targetDbName || "Substack Content"}". Please ensure the Notion integration has access to it.`
    );
  }

  const title = extractRichText(foundDb.title) || foundDb.title?.[0]?.plain_text || "Substack Database";
  const queryId = foundDb.id;
  const pageParentId =
    foundDb.parent?.type === "database_id" && foundDb.parent.database_id
      ? foundDb.parent.database_id
      : foundDb.id;

  return { queryId, pageParentId, title };
}

// Helper: query pages/rows from database or data source
export async function queryDatabaseRows(
  notion: Client,
  databaseId: string
): Promise<Array<{ id: string; properties?: Record<string, unknown> }>> {
  if (typeof (notion as unknown as { dataSources?: { query: Function } }).dataSources?.query === "function") {
    const queryRes = await (notion as unknown as { dataSources: { query: Function } }).dataSources.query({
      data_source_id: databaseId,
    });
    return queryRes.results;
  } else if (typeof (notion as unknown as { databases?: { query: Function } }).databases?.query === "function") {
    const queryRes = await (notion as unknown as { databases: { query: Function } }).databases.query({
      database_id: databaseId,
    });
    return queryRes.results;
  } else {
    throw new Error("Unable to query Notion database: query method unavailable on client.");
  }
}

// Helper: convert markdown draft text into structured Notion block objects
export function draftTextToNotionBlocks(draftText: string): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const lines = draftText.split(/\r?\n/);
  let currentParagraph: string[] = [];

  const flushParagraph = () => {
    if (currentParagraph.length > 0) {
      const text = currentParagraph.join(" ").trim();
      if (text) {
        for (let i = 0; i < text.length; i += 2000) {
          blocks.push({
            object: "block",
            type: "paragraph",
            paragraph: {
              rich_text: [
                {
                  type: "text",
                  text: { content: text.slice(i, i + 2000) },
                },
              ],
            },
          });
        }
      }
      currentParagraph = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (!line) {
      flushParagraph();
      continue;
    }

    if (line === "---" || line === "***" || line === "___") {
      flushParagraph();
      blocks.push({
        object: "block",
        type: "divider",
        divider: {},
      });
      continue;
    }

    if (line.startsWith("# ")) {
      flushParagraph();
      blocks.push({
        object: "block",
        type: "heading_1",
        heading_1: {
          rich_text: [{ type: "text", text: { content: line.slice(2).trim().slice(0, 2000) } }],
        },
      });
      continue;
    }

    if (line.startsWith("## ")) {
      flushParagraph();
      blocks.push({
        object: "block",
        type: "heading_2",
        heading_2: {
          rich_text: [{ type: "text", text: { content: line.slice(3).trim().slice(0, 2000) } }],
        },
      });
      continue;
    }

    if (line.startsWith("### ")) {
      flushParagraph();
      blocks.push({
        object: "block",
        type: "heading_3",
        heading_3: {
          rich_text: [{ type: "text", text: { content: line.slice(4).trim().slice(0, 2000) } }],
        },
      });
      continue;
    }

    if (line.startsWith("> ")) {
      flushParagraph();
      blocks.push({
        object: "block",
        type: "quote",
        quote: {
          rich_text: [{ type: "text", text: { content: line.slice(2).trim().slice(0, 2000) } }],
        },
      });
      continue;
    }

    if (line.startsWith("- ") || line.startsWith("* ")) {
      flushParagraph();
      blocks.push({
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: {
          rich_text: [{ type: "text", text: { content: line.slice(2).trim().slice(0, 2000) } }],
        },
      });
      continue;
    }

    const numMatch = line.match(/^\d+\.\s+(.*)$/);
    if (numMatch) {
      flushParagraph();
      blocks.push({
        object: "block",
        type: "numbered_list_item",
        numbered_list_item: {
          rich_text: [{ type: "text", text: { content: numMatch[1].trim().slice(0, 2000) } }],
        },
      });
      continue;
    }

    currentParagraph.push(line);
  }

  flushParagraph();
  return blocks;
}

// Helper: normalize title for loose matching across dashes, unicode, and spaces
export function normalizeTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D-]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

// Helper: match draft page titles against the original page title, accounting for prefixes, spaces, hyphens, and em dashes
export function isDraftTitleMatch(candidateTitle: string, originalTitle: string): boolean {
  const normCandidate = normalizeTitle(candidateTitle);
  const normOriginal = normalizeTitle(originalTitle);

  if (!normCandidate || !normOriginal) return false;

  const draftPrefixRegex = /^(?:\[\s*draft\s*\]|draft)\s*[:-]?\s*/i;
  if (!draftPrefixRegex.test(normCandidate)) {
    return false;
  }

  const strippedCandidate = normCandidate.replace(draftPrefixRegex, "").trim();
  if (strippedCandidate === normOriginal) {
    return true;
  }

  const cleanCandidate = strippedCandidate.replace(/^[:-]\s*/, "").trim();
  const cleanOriginal = normOriginal.replace(/^[:-]\s*/, "").trim();

  return cleanCandidate === cleanOriginal;
}

export interface CheckExistingDraftParams {
  originalPageTitle: string;
  sourcePageId?: string;
  databaseName?: string;
  databaseId?: string;
}

export interface CheckExistingDraftResult {
  exists: boolean;
  draftPageId?: string;
  draftPageTitle?: string;
}

// Function: check whether a draft for the given source page already exists in the Notion database
export async function findExistingDraft(
  params: CheckExistingDraftParams
): Promise<CheckExistingDraftResult> {
  const notion = getNotionClient();
  const { queryId } = await findSubstackDatabase(
    notion,
    params.databaseName,
    params.databaseId
  );

  const rows = await queryDatabaseRows(notion, queryId);

  for (const row of rows) {
    if (params.sourcePageId && row.id === params.sourcePageId) {
      continue;
    }

    const candidateTitle = getPageTitle(row);
    if (isDraftTitleMatch(candidateTitle, params.originalPageTitle)) {
      return {
        exists: true,
        draftPageId: row.id,
        draftPageTitle: candidateTitle,
      };
    }
  }

  return {
    exists: false,
  };
}

export interface SaveDraftParams {
  originalPageTitle: string;
  draftText: string;
  contentType?: string;
  databaseName?: string;
  databaseId?: string;
}

export interface SaveDraftResult {
  saved: boolean;
  alreadyExists?: boolean;
  draftPageId?: string;
  draftPageTitle?: string;
  message?: string;
}

// Function: save generated draft to Notion as a new separate page
export async function saveDraftToNotion(
  params: SaveDraftParams
): Promise<SaveDraftResult> {
  const notion = getNotionClient();
  const draftPageTitle = `Draft — ${params.originalPageTitle}`;

  logger.info(`Checking Notion database for existing draft: "${draftPageTitle}"...`);

  const { queryId, pageParentId, title: dbTitle } = await findSubstackDatabase(
    notion,
    params.databaseName,
    params.databaseId
  );

  // Check if a draft with this title already exists (using robust matching)
  const rows = await queryDatabaseRows(notion, queryId);
  const existingPage = rows.find(
    (row) => isDraftTitleMatch(getPageTitle(row), params.originalPageTitle)
  );

  if (existingPage) {
    const existingTitle = getPageTitle(existingPage);
    logger.info(
      `Draft already exists in Notion with title "${existingTitle}" (Page ID: ${existingPage.id}). Skipping creation to prevent duplicates.`,
      { existingPageId: existingPage.id, draftPageTitle }
    );
    return {
      saved: false,
      alreadyExists: true,
      draftPageId: existingPage.id,
      draftPageTitle,
      message: `Draft already exists with title "${draftPageTitle}". Skipped duplicate creation.`,
    };
  }

  // Convert draft text into structured Notion blocks (Requirement 4)
  const blocks = draftTextToNotionBlocks(params.draftText);
  const initialBlocks = blocks.slice(0, 100);
  const remainingBlocks = blocks.slice(100);

  // Prepare properties (Requirement 3: Status = "Idea", Source = "Notion", Content Type = original, Published URL empty)
  const properties: Record<string, unknown> = {
    Title: {
      title: [
        {
          type: "text",
          text: { content: draftPageTitle },
        },
      ],
    },
    Status: {
      select: { name: "Idea" },
    },
    Source: {
      select: { name: "Notion" },
    },
  };

  if (params.contentType) {
    properties["Content Type"] = {
      select: { name: params.contentType },
    };
  }

  logger.info(`Creating new draft page in Notion: "${draftPageTitle}"...`, {
    databaseId: pageParentId,
    dbTitle,
    blockCount: blocks.length,
  });

  let createdPage: any;
  try {
    createdPage = await notion.pages.create({
      parent: { database_id: pageParentId },
      properties: properties as any,
      children: initialBlocks as any,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error("Failed to create draft page in Notion due to API / permission error", {
      error: errorMsg,
      databaseId: pageParentId,
      draftPageTitle,
    });
    throw new Error(
      `Notion API error while saving draft page "${draftPageTitle}": ${errorMsg}. Please ensure the Notion integration has insert/create content access.`
    );
  }

  if (!createdPage?.id) {
    throw new Error(
      `Notion API did not return a valid page ID for draft "${draftPageTitle}".`
    );
  }

  // If there are more than 100 blocks, append remainder in chunks of 100
  if (remainingBlocks.length > 0) {
    for (let i = 0; i < remainingBlocks.length; i += 100) {
      const chunk = remainingBlocks.slice(i, i + 100);
      try {
        await notion.blocks.children.append({
          block_id: createdPage.id,
          children: chunk as any,
        });
      } catch (appendErr: unknown) {
        logger.warn("Warning: Could not append extra blocks to draft page", {
          pageId: createdPage.id,
          error: appendErr instanceof Error ? appendErr.message : String(appendErr),
        });
      }
    }
  }

  logger.info(`Successfully created draft page in Notion!`, {
    draftPageId: createdPage.id,
    draftPageTitle,
  });

  console.log(`\n==================================================`);
  console.log(`DRAFT SAVED TO NOTION AS SEPARATE PAGE:`);
  console.log(`PAGE TITLE: "${draftPageTitle}"`);
  console.log(`PAGE ID: ${createdPage.id}`);
  console.log(`STATUS: "Idea"`);
  console.log(`SOURCE: "Notion"`);
  console.log(`CONTENT TYPE: "${params.contentType || "(none)"}"`);
  console.log(`==================================================\n`);

  return {
    saved: true,
    alreadyExists: false,
    draftPageId: createdPage.id,
    draftPageTitle,
    message: `Draft successfully saved to Notion as separate page (ID: ${createdPage.id}).`,
  };
}

export interface ReadNotionPayload {
  databaseName?: string;
  databaseId?: string;
  /**
   * When provided by the scheduled task, read this exact Notion page
   * instead of scanning the database for the first Ready page.
   * The page must still have Status = "Ready".
   */
  sourcePageId?: string;
}

export interface ReadNotionResult {
  success: boolean;
  foundReadyPage: boolean;
  message?: string;
  pageId?: string;
  pageTitle?: string;
  status?: string;
  source?: string;
  contentType?: string;
  publishedUrl?: string;
  pageText?: string;
  properties?: Record<string, unknown>;
}

// Business logic function: can be called standalone or by Trigger.dev
export async function readNotionReadyPage(payload: ReadNotionPayload = {}): Promise<ReadNotionResult> {
  const notion = getNotionClient();
  const { queryId, title: databaseTitle } = await findSubstackDatabase(
    notion,
    payload.databaseName,
    payload.databaseId
  );

  logger.info("Database located", { databaseId: queryId, databaseTitle });

  let readyPage: { id: string; properties?: Record<string, unknown> } | undefined;

  if (payload.sourcePageId) {
    // Scheduled path: the caller already identified the exact source page.
    // Retrieve it directly so we don't re-scan the whole database.
    logger.info("Fetching specific source page by ID", { sourcePageId: payload.sourcePageId });
    let fetchedPage: Record<string, unknown>;
    try {
      fetchedPage = await notion.pages.retrieve({ page_id: payload.sourcePageId }) as unknown as Record<string, unknown>;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error("Failed to retrieve source page by ID", { sourcePageId: payload.sourcePageId, error: errorMsg });
      return {
        success: false,
        foundReadyPage: false,
        message: `Could not retrieve Notion page ${payload.sourcePageId}: ${errorMsg}`,
      };
    }

    const asRow = fetchedPage as { id: string; properties?: Record<string, unknown> };
    if (!isReadyPage(asRow)) {
      logger.warn("Source page found but Status is not Ready", { sourcePageId: payload.sourcePageId });
      return {
        success: false,
        foundReadyPage: false,
        message: `Page ${payload.sourcePageId} exists but does not have Status = "Ready".`,
      };
    }
    readyPage = asRow;
  } else {
    // Manual / standalone path: scan the database for the first Ready page (original behaviour).
    const rows = await queryDatabaseRows(notion, queryId);
    logger.info(`Retrieved ${rows.length} row(s) from database`, { databaseId: queryId });

    readyPage = rows.find(isReadyPage);

    if (!readyPage) {
      logger.warn('No page with Status="Ready" was found in the database.', {
        totalRows: rows.length,
      });
      return {
        success: false,
        foundReadyPage: false,
        message: 'No page found with Status="Ready".',
      };
    }
  }

  const pageTitle = getPageTitle(readyPage);
  logger.info("Found Ready page", { pageId: readyPage.id, pageTitle });

  // Step 4: Read the actual content inside the page
  const pageText = await getPageContentText(notion, readyPage.id);

  // Step 5: Log page title and text
  logger.info("Read Notion page content successfully", {
    pageId: readyPage.id,
    pageTitle,
    hasContent: Boolean(pageText.trim()),
    contentLength: pageText.length,
  });

    const status = getPropertyValue(readyPage, "Status") || "Ready";
    const source = getPropertyValue(readyPage, "Source");
    const contentType = getPropertyValue(readyPage, "Content Type");
    const publishedUrl = getPropertyValue(readyPage, "Published URL");

    logger.info("Extracted page properties", {
      status,
      source,
      contentType,
      publishedUrl,
    });

    console.log(`\n========================================`);
    console.log(`NOTION PAGE TITLE: "${pageTitle}"`);
    console.log(`PAGE ID: ${readyPage.id}`);
    console.log(`STATUS: "${status}"`);
    console.log(`SOURCE: "${source}"`);
    console.log(`CONTENT TYPE: "${contentType}"`);
    console.log(`PUBLISHED URL: "${publishedUrl}"`);
    console.log(`PAGE TEXT CONTENT:\n${pageText || "(Page body is currently empty)"}`);
    console.log(`========================================\n`);

    return {
      success: true,
      foundReadyPage: true,
      pageId: readyPage.id,
      pageTitle,
      status,
      source,
      contentType,
      publishedUrl,
      pageText: pageText || "",
      properties: readyPage.properties,
    };
  }

// Exported Trigger.dev standard task
export const readNotionReadyPageTask = task({
  id: "read-notion-ready-page",
  run: async (payload: ReadNotionPayload = {}): Promise<ReadNotionResult> => {
    return await readNotionReadyPage(payload);
  },
});

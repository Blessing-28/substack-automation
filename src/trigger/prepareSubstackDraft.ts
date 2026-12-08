import { task, logger } from "@trigger.dev/sdk";
import { Client } from "@notionhq/client";

export interface PrepareSubstackDraftPayload {
  draftPageId: string;
}

export interface PrepareSubstackDraftResult {
  success: boolean;
  message?: string;
  pageId?: string;
  rawTitle?: string;
  articleTitle?: string;
  body?: string;
  wordCount?: number;
  status?: string;
  source?: string;
  contentType?: string;
  publishedUrl?: string;
}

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

// Helper: format Notion rich text arrays with markdown annotations (bold, italic, code, links)
function formatRichText(richTextArray: unknown): string {
  if (!Array.isArray(richTextArray)) return "";
  return richTextArray
    .map(
      (item: {
        plain_text?: string;
        text?: { content?: string; link?: { url?: string } | null };
        annotations?: {
          bold?: boolean;
          italic?: boolean;
          strikethrough?: boolean;
          underline?: boolean;
          code?: boolean;
        };
        href?: string | null;
      }) => {
        let content = item.text?.content || item.plain_text || "";
        if (!content) return "";
        if (item.annotations?.code) content = `\`${content}\``;
        if (item.annotations?.bold) content = `**${content}**`;
        if (item.annotations?.italic) content = `*${content}*`;
        if (item.annotations?.strikethrough) content = `~~${content}~~`;
        const url = item.text?.link?.url || item.href;
        if (url) content = `[${content}](${url})`;
        return content;
      }
    )
    .join("");
}

// Helper: extract simple property value from a Notion page
function getPropertyValue(page: { properties?: Record<string, unknown> }, propertyName: string): string {
  const props = page.properties || {};
  for (const [key, value] of Object.entries(props)) {
    if (key.toLowerCase() === propertyName.toLowerCase()) {
      const p = value as {
        type?: string;
        select?: { name?: string };
        status?: { name?: string };
        rich_text?: Array<{ plain_text?: string }>;
        title?: Array<{ plain_text?: string }>;
        url?: string;
      };
      if (p.select?.name) return p.select.name;
      if (p.status?.name) return p.status.name;
      if (p.url) return p.url;
      if (p.rich_text) return p.rich_text.map((t) => t.plain_text || "").join("");
      if (p.title) return p.title.map((t) => t.plain_text || "").join("");
    }
  }
  return "";
}

// Helper: convert Notion block children into clean, structured Markdown for Substack
function blocksToMarkdown(blocks: Array<Record<string, unknown>>): string {
  const parts: string[] = [];
  let numberedListCounter = 1;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const type = block.type as string;

    if (type !== "numbered_list_item") {
      numberedListCounter = 1;
    }

    switch (type) {
      case "heading_1": {
        const text = formatRichText((block.heading_1 as any)?.rich_text);
        if (text) parts.push(`# ${text}`);
        break;
      }
      case "heading_2": {
        const text = formatRichText((block.heading_2 as any)?.rich_text);
        if (text) parts.push(`## ${text}`);
        break;
      }
      case "heading_3": {
        const text = formatRichText((block.heading_3 as any)?.rich_text);
        if (text) parts.push(`### ${text}`);
        break;
      }
      case "paragraph": {
        const text = formatRichText((block.paragraph as any)?.rich_text);
        if (text) parts.push(text);
        break;
      }
      case "bulleted_list_item": {
        const text = formatRichText((block.bulleted_list_item as any)?.rich_text);
        if (text) parts.push(`- ${text}`);
        break;
      }
      case "numbered_list_item": {
        const text = formatRichText((block.numbered_list_item as any)?.rich_text);
        if (text) {
          parts.push(`${numberedListCounter}. ${text}`);
          numberedListCounter++;
        }
        break;
      }
      case "to_do": {
        const checked = (block.to_do as any)?.checked ? "x" : " ";
        const text = formatRichText((block.to_do as any)?.rich_text);
        if (text) parts.push(`- [${checked}] ${text}`);
        break;
      }
      case "quote": {
        const text = formatRichText((block.quote as any)?.rich_text);
        if (text) parts.push(`> ${text}`);
        break;
      }
      case "callout": {
        const text = formatRichText((block.callout as any)?.rich_text);
        if (text) parts.push(`> ${text}`);
        break;
      }
      case "divider": {
        parts.push(`---`);
        break;
      }
      case "code": {
        const lang = (block.code as any)?.language || "";
        const text = formatRichText((block.code as any)?.rich_text);
        parts.push(`\`\`\`${lang}\n${text}\n\`\`\``);
        break;
      }
      default: {
        const genericData = block[type] as { rich_text?: unknown[] } | undefined;
        if (genericData?.rich_text) {
          const text = formatRichText(genericData.rich_text);
          if (text) parts.push(text);
        }
        break;
      }
    }
  }

  return parts.join("\n\n").trim();
}

/**
 * Reads an existing Notion draft page and prepares article title and formatted markdown body
 * suitable for copying directly into the Substack editor.
 */
export async function prepareSubstackDraft(
  payload: PrepareSubstackDraftPayload
): Promise<PrepareSubstackDraftResult> {
  if (!payload?.draftPageId) {
    logger.error("Missing required draftPageId in payload");
    return {
      success: false,
      message: "Please provide a valid 'draftPageId' in the task payload.",
    };
  }

  const notion = getNotionClient();
  logger.info(`Fetching Notion draft page with ID: ${payload.draftPageId}...`);

  // Step 1: Retrieve the Notion page metadata
  let page: any;
  try {
    page = await notion.pages.retrieve({ page_id: payload.draftPageId });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Failed to retrieve Notion page (${payload.draftPageId})`, { error: errorMsg });
    return {
      success: false,
      pageId: payload.draftPageId,
      message: `Failed to retrieve Notion draft page: ${errorMsg}`,
    };
  }

  // Extract page properties
  const rawTitle = getPropertyValue(page, "Title") || "Untitled Draft";
  const status = getPropertyValue(page, "Status");
  const source = getPropertyValue(page, "Source");
  const contentType = getPropertyValue(page, "Content Type");
  const publishedUrl = getPropertyValue(page, "Published URL");

  // Clean article title (stripping "Draft — ", "Draft - ", "[Draft] " prefix if present)
  const articleTitle =
    rawTitle.replace(/^(?:\[\s*draft\s*\]|draft)\s*[:-—–]?\s*/i, "").trim() || rawTitle;

  // Step 2: Retrieve all block children inside the draft page (with pagination)
  logger.info(`Fetching block children for draft page (${payload.draftPageId})...`);
  const blocks: Array<Record<string, unknown>> = [];
  let cursor: string | undefined = undefined;

  try {
    do {
      const response = await notion.blocks.children.list({
        block_id: payload.draftPageId,
        start_cursor: cursor,
        page_size: 100,
      });

      blocks.push(...(response.results as Array<Record<string, unknown>>));
      cursor = response.has_more && response.next_cursor ? response.next_cursor : undefined;
    } while (cursor);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Failed to fetch block children for page (${payload.draftPageId})`, {
      error: errorMsg,
    });
    return {
      success: false,
      pageId: payload.draftPageId,
      rawTitle,
      articleTitle,
      message: `Failed to retrieve draft blocks from Notion: ${errorMsg}`,
    };
  }

  // Step 3: Convert Notion blocks into structured Markdown
  const body = blocksToMarkdown(blocks);
  const wordCount = body.split(/\s+/).filter(Boolean).length;

  logger.info(`Prepared Substack draft successfully`, {
    pageId: payload.draftPageId,
    articleTitle,
    wordCount,
    blocksCount: blocks.length,
  });

  console.log(`\n==================================================`);
  console.log(`PREPARED SUBSTACK DRAFT (READY TO COPY)`);
  console.log(`==================================================`);
  console.log(`ARTICLE TITLE:\n${articleTitle}\n`);
  console.log(`PAGE ID: ${payload.draftPageId}`);
  console.log(`WORD COUNT: ${wordCount} words`);
  console.log(`==================================================`);
  console.log(`BODY:\n\n${body || "(Page body is currently empty)"}`);
  console.log(`\n==================================================\n`);

  return {
    success: true,
    pageId: payload.draftPageId,
    rawTitle,
    articleTitle,
    body,
    wordCount,
    status,
    source,
    contentType,
    publishedUrl,
    message: "Substack draft prepared successfully and formatted for copy-paste.",
  };
}

// Exported Trigger.dev task
export const prepareSubstackDraftTask = task({
  id: "prepare-substack-draft",
  run: async (
    payload: PrepareSubstackDraftPayload
  ): Promise<PrepareSubstackDraftResult> => {
    return await prepareSubstackDraft(payload);
  },
});

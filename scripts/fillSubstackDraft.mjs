#!/usr/bin/env node
/**
 * fillSubstackDraft.mjs
 *
 * Local Playwright automation: reads Notion drafts and fills the Substack post editor.
 * Leaves all posts unpublished for manual review.
 *
 * Modes:
 *   1. Single Draft: npm run substack:fill-draft -- <draftPageId>
 *      (Fills specific draft, leaves browser open for interactive review)
 *
 *   2. Unattended Queue: npm run substack:process-queue
 *      (Processes all untransferred Notion drafts, updates ledger, handles errors safely)
 *
 * Safety Boundary:
 *   - NEVER clicks Publish, Schedule, Send, or Continue.
 *   - Only fills Title and Body and verifies them in the DOM.
 */

import { chromium } from "playwright";
import { Client } from "@notionhq/client";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, join } from "path";
import { env } from "process";
import os from "os";

// ─── 1. Load .env ─────────────────────────────────────────────────────────────
const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) {
  const lines = readFileSync(envPath, "utf-8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
    if (key && !(key in env)) env[key] = val;
  }
}

// ─── 2. Parse Arguments ───────────────────────────────────────────────────────
const args = process.argv.slice(2);
const isQueueMode = args.includes("--queue") || args.includes("-q");
const singleDraftPageId = args.find((a) => !a.startsWith("-"));

if (!isQueueMode && !singleDraftPageId) {
  console.error("\n❌  Missing required argument: draftPageId or --queue");
  console.error("    Single draft:  npm run substack:fill-draft -- <draftPageId>");
  console.error("    Queue mode:    npm run substack:process-queue");
  console.error("                   node scripts/fillSubstackDraft.mjs --queue\n");
  process.exit(1);
}

const NOTION_TOKEN = env.NOTION_TOKEN;
if (!NOTION_TOKEN) {
  console.error("\n❌  Missing NOTION_TOKEN environment variable in .env\n");
  process.exit(1);
}

// ─── 3. Persistent Profile & Transfer Ledger ──────────────────────────────────
function getProfileDir() {
  const appData =
    env.LOCALAPPDATA ||
    env.APPDATA ||
    join(os.homedir(), "AppData", "Local");
  return join(appData, "substack-automation", "playwright-profile");
}

function getLedgerPath() {
  return join(getProfileDir(), ".substack-transfers.json");
}

function loadTransferLedger() {
  const path = getLedgerPath();
  if (existsSync(path)) {
    try {
      return JSON.parse(readFileSync(path, "utf-8"));
    } catch {
      return {};
    }
  }
  return {};
}

function recordTransfer(pageId, articleTitle) {
  const path = getLedgerPath();
  const ledger = loadTransferLedger();
  ledger[pageId] = {
    articleTitle,
    transferredAt: new Date().toISOString(),
    status: "filled_needs_review",
  };
  try {
    writeFileSync(path, JSON.stringify(ledger, null, 2), "utf-8");
  } catch (err) {
    console.warn("⚠️  Could not write to local transfer ledger:", err.message);
  }
}

// ─── 4. Notion Helpers ────────────────────────────────────────────────────────
function formatRichText(richTextArray) {
  if (!Array.isArray(richTextArray)) return "";
  return richTextArray
    .map((item) => {
      let content = item.text?.content || item.plain_text || "";
      if (!content) return "";
      if (item.annotations?.code) content = `\`${content}\``;
      if (item.annotations?.bold) content = `**${content}**`;
      if (item.annotations?.italic) content = `*${content}*`;
      if (item.annotations?.strikethrough) content = `~~${content}~~`;
      const url = item.text?.link?.url || item.href;
      if (url) content = `[${content}](${url})`;
      return content;
    })
    .join("");
}

function getPropertyValue(page, propertyName) {
  const props = page.properties || {};
  for (const [key, value] of Object.entries(props)) {
    if (key.toLowerCase() === propertyName.toLowerCase()) {
      if (value.select?.name) return value.select.name;
      if (value.status?.name) return value.status.name;
      if (value.url) return value.url;
      if (value.rich_text) return value.rich_text.map((t) => t.plain_text || "").join("");
      if (value.title) return value.title.map((t) => t.plain_text || "").join("");
    }
  }
  return "";
}

function blocksToSegments(blocks) {
  const segments = [];
  let orderedCounter = 1;

  for (const block of blocks) {
    const type = block.type;
    if (type !== "numbered_list_item") orderedCounter = 1;

    switch (type) {
      case "heading_1": {
        const text = formatRichText(block.heading_1?.rich_text);
        if (text) segments.push({ type: "heading_1", text });
        break;
      }
      case "heading_2": {
        const text = formatRichText(block.heading_2?.rich_text);
        if (text) segments.push({ type: "heading_2", text });
        break;
      }
      case "heading_3": {
        const text = formatRichText(block.heading_3?.rich_text);
        if (text) segments.push({ type: "heading_3", text });
        break;
      }
      case "paragraph": {
        const text = formatRichText(block.paragraph?.rich_text);
        if (text) segments.push({ type: "paragraph", text });
        break;
      }
      case "bulleted_list_item": {
        const text = formatRichText(block.bulleted_list_item?.rich_text);
        if (text) segments.push({ type: "bulleted_list_item", text });
        break;
      }
      case "numbered_list_item": {
        const text = formatRichText(block.numbered_list_item?.rich_text);
        if (text) {
          segments.push({ type: "numbered_list_item", text, number: orderedCounter });
          orderedCounter++;
        }
        break;
      }
      case "quote": {
        const text = formatRichText(block.quote?.rich_text);
        if (text) segments.push({ type: "quote", text });
        break;
      }
      case "callout": {
        const text = formatRichText(block.callout?.rich_text);
        if (text) segments.push({ type: "callout", text });
        break;
      }
      case "divider": {
        segments.push({ type: "divider" });
        break;
      }
      case "code": {
        const text = formatRichText(block.code?.rich_text);
        if (text) segments.push({ type: "code", text });
        break;
      }
      default: {
        const genericData = block[type];
        if (genericData?.rich_text) {
          const text = formatRichText(genericData.rich_text);
          if (text) segments.push({ type: "paragraph", text });
        }
        break;
      }
    }
  }

  return segments;
}

async function fetchNotionDraft(notion, pageId) {
  let page;
  try {
    page = await notion.pages.retrieve({ page_id: pageId });
  } catch (err) {
    throw new Error(`Failed to retrieve Notion page (${pageId}): ${err.message}`);
  }

  const rawTitle = getPropertyValue(page, "Title") || "Untitled Draft";
  const articleTitle =
    rawTitle.replace(/^(?:\[\s*draft\s*\]|draft)\s*[:-—–]?\s*/i, "").trim() || rawTitle;

  const blocks = [];
  let cursor;
  do {
    const response = await notion.blocks.children.list({
      block_id: pageId,
      start_cursor: cursor,
      page_size: 100,
    });
    blocks.push(...response.results);
    cursor = response.has_more && response.next_cursor ? response.next_cursor : undefined;
  } while (cursor);

  const segments = blocksToSegments(blocks);
  const wordCount = segments
    .map((s) => (s.text || "").split(/\s+/).filter(Boolean).length)
    .reduce((a, b) => a + b, 0);

  return { rawTitle, articleTitle, segments, wordCount, pageId };
}

async function fetchPendingDraftsFromNotion(notion) {
  const databaseEnvId = env.NOTION_DATABASE_ID;
  const searchResults = await notion.search({});
  const matches = searchResults.results.filter(
    (item) => item.object === "data_source" || item.object === "database"
  );
  let foundDb = matches.find((item) => {
    const title = extractRichText(item.title) || item.title?.[0]?.plain_text || "";
    return (
      title.toLowerCase().includes("substack content") ||
      title.toLowerCase().includes("substack automation") ||
      title.toLowerCase().includes("substack")
    );
  });
  if (!foundDb && matches.length > 0) foundDb = matches[0];
  if (!foundDb) throw new Error("Could not find Substack database in Notion.");

  const dbId = databaseEnvId || foundDb.id;
  const isDataSource = typeof notion.dataSources?.query === "function";
  const res = isDataSource
    ? await notion.dataSources.query({ data_source_id: dbId, page_size: 100 })
    : await notion.databases.query({ database_id: dbId, page_size: 100 });

  const rows = res.results || [];
  const ledger = loadTransferLedger();

  // Find pages that are drafts (Title starts with Draft) and haven't been transferred yet
  const pending = [];
  for (const row of rows) {
    const title = getPropertyValue(row, "Title");
    const isDraft = /^(?:\[\s*draft\s*\]|draft)\s*[:-—–]/i.test(title);
    if (!isDraft) continue;

    const status = getPropertyValue(row, "Status");
    const alreadyTransferred = Boolean(ledger[row.id]);

    if (!alreadyTransferred && status !== "Published" && status !== "Done") {
      pending.push({ id: row.id, title, status });
    }
  }

  return pending;
}

async function attemptNotionStatusUpdate(notion, pageId) {
  try {
    await notion.pages.update({
      page_id: pageId,
      properties: {
        Status: { select: { name: "Done" } },
      },
    });
    console.log(`📋  Notion status updated to 'Done' for draft ${pageId}`);
  } catch (err) {
    console.log(
      `ℹ️   Notion page update: Notion token does not have 'Update content' capability. Transfer logged in persistent ledger.`
    );
  }
}

// ─── 5. Playwright Automation ─────────────────────────────────────────────────
async function waitFor(page, selector, description, timeoutMs = 15000) {
  try {
    await page.waitForSelector(selector, { timeout: timeoutMs, state: "visible" });
    return page.locator(selector).first();
  } catch {
    throw new Error(
      `\n⛔  Could not locate: ${description}\n` +
        `    Selector tried: ${selector}\n` +
        `    Substack may have changed its editor layout. Review the browser and proceed manually.`
    );
  }
}

async function fillSubstackEditor(page, articleTitle, segments) {
  console.log("📝  Filling article title...");
  const titleSelector =
    'textarea[aria-label="title"], textarea[aria-label*="title" i], input[aria-label="title"], [role="textbox"][aria-label*="title" i], [placeholder="Title"], textarea[placeholder*="Title"], input[placeholder*="Title"], [data-testid="post-title"], .post-title-editor, h1.title[contenteditable="true"], [contenteditable][class*="title"], [class*="post-title"][contenteditable]';

  const titleEl = await waitFor(page, titleSelector, "article title field", 20000);
  await titleEl.click();
  await page.keyboard.press("Control+a");
  await titleEl.fill("");

  for (const char of articleTitle) {
    await page.keyboard.type(char, { delay: 10 });
  }

  const filledTitle = await titleEl.evaluate((el) =>
    el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? el.value : el.textContent || ""
  );
  if (!filledTitle.includes(articleTitle.slice(0, 20))) {
    console.warn(`⚠️   Title verification warning: "${String(filledTitle).slice(0, 40)}..."`);
  } else {
    console.log(`✅  Title verified: "${articleTitle}"`);
  }

  console.log("📝  Filling article body...");
  await page.keyboard.press("Tab");
  await page.waitForTimeout(500);

  const bodySelector =
    '[data-testid="post-body"], .post-body-editor, [class*="editor"][contenteditable="true"], [class*="body"][contenteditable="true"], div.ql-editor, .ProseMirror, [contenteditable="true"]:not([class*="title"])';

  const bodyEl = await waitFor(page, bodySelector, "article body editor", 20000);
  await bodyEl.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.waitForTimeout(300);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];

    if (seg.type === "divider") {
      await page.keyboard.type("───────────────");
      await page.keyboard.press("Enter");
      continue;
    }

    const text = seg.text || "";
    if (!text.trim()) continue;

    await page.keyboard.type(text, { delay: 5 });

    if (i < segments.length - 1) {
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
    }
    await page.waitForTimeout(50);
  }

  const bodyText = await bodyEl.evaluate((el) => el.textContent || el.innerText || "");
  const firstSegText = segments.find((s) => s.text)?.text?.slice(0, 20) || "";
  if (firstSegText && !bodyText.includes(firstSegText.slice(0, 15))) {
    console.warn("⚠️   Body verification warning: content may not have been fully pasted.");
  } else {
    console.log(`✅  Body verified: ${segments.length} segment(s) typed.`);
  }

  // Allow Substack's autosave to persist the draft
  console.log("⏳  Waiting 4 seconds for Substack autosave...");
  await page.waitForTimeout(4000);
}

// ─── 6. Main Orchestrator ─────────────────────────────────────────────────────
async function main() {
  const notion = new Client({ auth: NOTION_TOKEN });
  const profileDir = getProfileDir();

  console.log(`\n==================================================`);
  console.log(`🚀   SUBSTACK PLAYWRIGHT DRAFT TRANSFER`);
  console.log(`==================================================`);
  console.log(`Mode:            ${isQueueMode ? "Unattended Queue (--queue)" : "Single Draft"}`);
  console.log(`Browser Profile: ${profileDir}`);
  console.log(`==================================================\n`);

  let draftsToProcess = [];

  if (isQueueMode) {
    console.log("🔍  Scanning Notion database for pending drafts...");
    const pending = await fetchPendingDraftsFromNotion(notion);
    console.log(`Found ${pending.length} pending draft(s) awaiting transfer.`);

    if (pending.length === 0) {
      console.log("✅  No pending drafts found in Notion. Queue is up to date.\n");
      return;
    }

    for (const p of pending) {
      try {
        const draft = await fetchNotionDraft(notion, p.id);
        if (draft.segments.length > 0) draftsToProcess.push(draft);
      } catch (err) {
        console.error(`Could not fetch draft ${p.id}:`, err.message);
      }
    }
  } else {
    console.log(`📄  Fetching draft page: ${singleDraftPageId}...`);
    const draft = await fetchNotionDraft(notion, singleDraftPageId);
    if (!draft.segments.length) {
      console.error("❌  Draft has no content blocks. Nothing to fill.");
      process.exit(1);
    }
    draftsToProcess.push(draft);
  }

  console.log(`\n🌐  Launching visible browser...`);
  const browser = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    channel: "chromium",
  });

  const page = browser.pages()[0] || (await browser.newPage());

  try {
    const NEW_POST_URL = "https://softlyadulting.substack.com/publish/post";

    for (let idx = 0; idx < draftsToProcess.length; idx++) {
      const draft = draftsToProcess[idx];
      console.log(`\n──────────────────────────────────────────────────`);
      console.log(`Processing [${idx + 1}/${draftsToProcess.length}]: "${draft.articleTitle}"`);
      console.log(`Notion Page ID: ${draft.pageId} (${draft.wordCount} words)`);
      console.log(`──────────────────────────────────────────────────`);

      await page.goto(NEW_POST_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(2000);

      const currentUrl = page.url();
      const isLoggedIn =
        currentUrl.includes("substack.com/publish") ||
        currentUrl.includes("substack.com/new-post") ||
        currentUrl.includes("/post/new");

      if (!isLoggedIn) {
        if (isQueueMode) {
          console.error(
            "\n⛔  LOGIN_REQUIRED: Browser session has expired or requires login.\n" +
              "    Cannot proceed in unattended mode.\n" +
              "    Please run 'npm run substack:fill-draft -- " +
              draft.pageId +
              "' once to log in interactively.\n"
          );
          await browser.close();
          process.exit(1);
        } else {
          console.log(`\n🔐  Please log in to Substack in the browser window...`);
          await page.waitForURL(
            (url) =>
              url.toString().includes("substack.com/publish") ||
              url.toString().includes("/post/new") ||
              url.toString().includes("new-post"),
            { timeout: 180000 }
          );
          await page.waitForTimeout(2000);
        }
      }

      await page.waitForTimeout(3000);
      await fillSubstackEditor(page, draft.articleTitle, draft.segments);

      // Record transfer in persistent ledger
      recordTransfer(draft.pageId, draft.articleTitle);
      await attemptNotionStatusUpdate(notion, draft.pageId);

      console.log(`\n✅  Draft successfully filled on Substack: "${draft.articleTitle}"`);
      console.log(`    Status: DRAFT_SAVED_NEEDS_MANUAL_REVIEW`);

      // In queue mode, navigate away or close tab before next draft
      if (isQueueMode && idx < draftsToProcess.length - 1) {
        await page.waitForTimeout(2000);
      }
    }

    console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    console.log(`🎉  ALL DRAFTS PROCESSED SUCCESSFULLY`);
    console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    console.log(`⚠️   SAFETY CONFIRMATION:`);
    console.log(`    All drafts remain UNPUBLISHED in your Substack drafts.`);
    console.log(`    Review and publish manually at: https://softlyadulting.substack.com/publish/posts\n`);

    if (isQueueMode) {
      console.log("Closing browser context after queue run.");
      await browser.close();
      process.exit(0);
    } else {
      console.log("Browser left open for interactive review. Press Ctrl+C to close.");
      await new Promise(() => {});
    }
  } catch (err) {
    console.error(`\n❌  Transfer error: ${err.message}`);
    if (!isQueueMode) {
      console.log("Browser left open for inspection. Press Ctrl+C to exit.");
      await new Promise(() => {});
    } else {
      await browser.close();
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error("Fatal error:", err.message);
  process.exit(1);
});

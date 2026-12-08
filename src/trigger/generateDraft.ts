import { task, logger } from "@trigger.dev/sdk";
import {
  readNotionReadyPage,
  saveDraftToNotion,
  findExistingDraft,
  ReadNotionPayload,
  SaveDraftResult,
} from "./notion";
import { generateSubstackDraft, GenerateDraftOutput } from "./ai";

export interface GenerateDraftFromNotionPayload extends ReadNotionPayload {
  model?: string;
  fallbackTextIfEmpty?: string;
}

export interface GenerateDraftFromNotionResult {
  success: boolean;
  message?: string;
  pageId?: string;
  pageTitle?: string;
  status?: string;
  source?: string;
  contentType?: string;
  draft?: string;
  modelUsed?: string;
  wordCount?: number;
  draftPageId?: string;
  draftPageTitle?: string;
  draftSaved?: boolean;
  draftAlreadyExists?: boolean;
}

/**
 * Core business logic: Reads the Notion page with Status = "Ready" and uses Gemini
 * to transform raw notes into a structured Substack draft.
 */
export async function generateDraftFromNotion(
  payload: GenerateDraftFromNotionPayload = {}
): Promise<GenerateDraftFromNotionResult> {
  logger.info("Starting Notion -> AI writing pipeline...");

  // Step 1: Read Notion database and find the "Ready" page
  const notionResult = await readNotionReadyPage(payload);

  if (!notionResult.foundReadyPage || !notionResult.pageId) {
    logger.warn('No Notion page with Status="Ready" was found. Halting AI draft step.');
    return {
      success: false,
      message: 'No Notion page with Status="Ready" was found in your database.',
    };
  }

  const { pageId, pageTitle, pageText, status, source, contentType } = notionResult;

  // Step 2: Check page text content
  let contentToEdit = (pageText || "").trim();

  if (!contentToEdit) {
    if (payload.fallbackTextIfEmpty) {
      logger.info("Page body is empty; using provided fallbackTextIfEmpty for testing.", {
        fallbackText: payload.fallbackTextIfEmpty,
      });
      contentToEdit = payload.fallbackTextIfEmpty;
    } else {
      logger.warn(
        `Found page "${pageTitle}", but the page body is currently empty in Notion.`,
        { pageId, pageTitle }
      );
      return {
        success: false,
        pageId,
        pageTitle,
        status,
        source,
        contentType,
        message:
          "The Notion page body is currently empty. Please write your raw notes or text inside the page in Notion, then run this task again.",
      };
    }
  }

  // Step 3: Check whether a draft already exists in Notion before calling Gemini
  logger.info(`Checking if a draft already exists in Notion for "${pageTitle}"...`);
  const existingDraftCheck = await findExistingDraft({
    originalPageTitle: pageTitle || "Untitled",
    sourcePageId: pageId,
    databaseId: payload.databaseId,
    databaseName: payload.databaseName,
  });

  if (existingDraftCheck.exists) {
    logger.info(
      `Draft already exists in Notion ("${existingDraftCheck.draftPageTitle}" - ID: ${existingDraftCheck.draftPageId}). Skipping AI generation to prevent duplicates.`,
      {
        pageId,
        pageTitle,
        draftPageId: existingDraftCheck.draftPageId,
        draftPageTitle: existingDraftCheck.draftPageTitle,
      }
    );

    console.log(`\n==================================================`);
    console.log(`DRAFT ALREADY EXISTS IN NOTION — SKIPPING GEMINI:`);
    console.log(`SOURCE PAGE TITLE: "${pageTitle}"`);
    console.log(`EXISTING DRAFT TITLE: "${existingDraftCheck.draftPageTitle}"`);
    console.log(`EXISTING DRAFT ID: ${existingDraftCheck.draftPageId}`);
    console.log(`==================================================\n`);

    return {
      success: true,
      pageId,
      pageTitle,
      status,
      source,
      contentType,
      draftSaved: false,
      draftAlreadyExists: true,
      draftPageId: existingDraftCheck.draftPageId,
      draftPageTitle: existingDraftCheck.draftPageTitle,
      message: `Draft already exists in Notion with title "${existingDraftCheck.draftPageTitle}". Skipped calling Gemini and skipped page creation.`,
    };
  }

  // Step 4: Send content to Gemini AI for drafting
  logger.info("Submitting raw content to Gemini AI for drafting...", {
    pageId,
    pageTitle,
    contentLength: contentToEdit.length,
    source,
    contentType,
  });

  const aiResult: GenerateDraftOutput = await generateSubstackDraft({
    title: pageTitle,
    body: contentToEdit,
    source,
    contentType,
    model: payload.model,
  });

  // Step 4: Log the generated Substack draft
  logger.info("Successfully generated Substack draft", {
    pageId,
    pageTitle,
    model: aiResult.model,
    wordCount: aiResult.wordCount,
  });

  console.log(`\n==================================================`);
  console.log(`GENERATED SUBSTACK DRAFT FOR: "${pageTitle}"`);
  console.log(`MODEL USED: ${aiResult.model} (${aiResult.wordCount} words)`);
  console.log(`==================================================\n`);
  console.log(aiResult.draftText);
  console.log(`\n==================================================\n`);

  // Step 5: Save generated draft to Notion as a new separate page
  let saveResult: SaveDraftResult | undefined;
  try {
    saveResult = await saveDraftToNotion({
      originalPageTitle: pageTitle || "Untitled",
      draftText: aiResult.draftText,
      contentType,
      databaseId: payload.databaseId,
      databaseName: payload.databaseName,
    });
  } catch (saveErr: unknown) {
    const errorMsg = saveErr instanceof Error ? saveErr.message : String(saveErr);
    logger.error("Failed to save draft to Notion", { error: errorMsg, pageTitle });
    return {
      success: false,
      pageId,
      pageTitle,
      status,
      source,
      contentType,
      draft: aiResult.draftText,
      modelUsed: aiResult.model,
      wordCount: aiResult.wordCount,
      draftSaved: false,
      message: `AI draft generated successfully, but failed to save to Notion: ${errorMsg}`,
    };
  }

  return {
    success: true,
    pageId,
    pageTitle,
    status,
    source,
    contentType,
    draft: aiResult.draftText,
    modelUsed: aiResult.model,
    wordCount: aiResult.wordCount,
    draftSaved: saveResult?.saved,
    draftAlreadyExists: saveResult?.alreadyExists,
    draftPageId: saveResult?.draftPageId,
    draftPageTitle: saveResult?.draftPageTitle,
    message: saveResult?.message,
  };
}

// Exported standard Trigger.dev task
export const generateDraftFromNotionTask = task({
  id: "generate-draft-from-notion",
  run: async (
    payload: GenerateDraftFromNotionPayload = {}
  ): Promise<GenerateDraftFromNotionResult> => {
    return await generateDraftFromNotion(payload);
  },
});

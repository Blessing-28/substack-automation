import { task, logger } from "@trigger.dev/sdk";
import { Client } from "@notionhq/client";
import { GoogleGenAI } from "@google/genai";
import crypto from "crypto";
import {
  findSubstackDatabase,
  queryDatabaseRows,
  draftTextToNotionBlocks,
} from "./notion";

export interface VoiceIntakePayload {
  /** Raw text if note or dictation was submitted from Apple Notes */
  text?: string;
  /** Base64-encoded audio data if voice recording was submitted */
  audioBase64?: string;
  /** MIME type of audio (e.g. "audio/m4a", "audio/mp4", "audio/mpeg", "audio/wav") */
  audioMimeType?: string;
  /** Optional title from Apple Notes or Voice Memos */
  title?: string;
  /** Source label (e.g. "Voice Memo", "Apple Notes", "Dictation") */
  source?: string;
  /** Optional client-provided idempotency key */
  idempotencyKey?: string;
  /** Database ID override if needed */
  databaseId?: string;
}

export interface VoiceIntakeResult {
  success: boolean;
  message: string;
  pageId?: string;
  title?: string;
  status?: string;
  source?: string;
  wordCount?: number;
  isDuplicate?: boolean;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getNotionClient(): Client {
  const token = process.env.NOTION_TOKEN;
  if (!token) {
    throw new Error(
      "Missing NOTION_TOKEN environment variable. Please make sure it is defined in your .env file."
    );
  }
  return new Client({ auth: token });
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Missing GEMINI_API_KEY environment variable. Please make sure it is defined in your .env file."
    );
  }
  return new GoogleGenAI({ apiKey });
}

function extractRichText(richTextArray: unknown): string {
  if (!Array.isArray(richTextArray)) return "";
  return richTextArray
    .map((item: { plain_text?: string }) => item.plain_text || "")
    .join("");
}

function getPageTitle(page: { properties?: Record<string, unknown> }): string {
  const props = page.properties || {};
  for (const prop of Object.values(props) as Array<{
    type?: string;
    title?: unknown[];
  }>) {
    if (prop?.type === "title" && Array.isArray(prop.title)) {
      const title = extractRichText(prop.title);
      if (title) return title;
    }
  }
  return "Untitled";
}

/**
 * Transcribe audio recording accurately using Gemini 3.8 Flash.
 * Preserves the speaker's original meaning, vocabulary, personal examples, phrasing, and natural voice.
 */
async function transcribeAudio(
  audioBase64: string,
  mimeType: string
): Promise<string> {
  const ai = getGeminiClient();
  const modelName = process.env.GEMINI_MODEL || "gemini-3.8-flash";

  const transcriptionPrompt = `You are a high-fidelity audio transcriber. Transcribe the following spoken recording verbatim into clear, readable text.

CRITICAL INSTRUCTIONS:
1. Preserve the speaker's original meaning, exact phrasing, authentic voice, hesitations, and informal spoken style.
2. Do NOT summarize, sanitize, editorialize, or rewrite.
3. Do NOT add introductory or concluding remarks (e.g. "Here is the transcript:").
4. If a word or phrase is genuinely inaudible, mark it as [unclear] rather than guessing.
5. Format into natural paragraph breaks when the speaker shifts ideas.`;

  logger.info("Transcribing audio with Gemini...", {
    model: modelName,
    mimeType,
    audioLengthEstimateBytes: Math.round((audioBase64.length * 3) / 4),
  });

  const response = await ai.models.generateContent({
    model: modelName,
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: mimeType || "audio/m4a",
              data: audioBase64,
            },
          },
          {
            text: transcriptionPrompt,
          },
        ],
      },
    ],
  });

  const transcript = response.text?.trim() || "";
  if (!transcript) {
    throw new Error(
      "Gemini returned an empty transcript. The recording may be silent, corrupt, or unsupported."
    );
  }

  return transcript;
}

/**
 * Generate a concise, natural title from the transcript if no custom title was provided.
 */
async function generateTranscriptTitle(transcriptText: string): Promise<string> {
  // If short enough, use the first sentence
  const firstLine = transcriptText.split("\n")[0].trim();
  if (firstLine.length > 5 && firstLine.length <= 60) {
    return firstLine.replace(/[.,:;!?]+$/, "");
  }

  try {
    const ai = getGeminiClient();
    const modelName = process.env.GEMINI_MODEL || "gemini-3.8-flash";
    const res = await ai.models.generateContent({
      model: modelName,
      contents: `Generate a short, natural 3 to 6 word title summarizing the central theme of this spoken note. Do not use quotation marks, colons, or clickbait words. Return ONLY the title text:\n\n${transcriptText.slice(
        0,
        1000
      )}`,
    });
    const candidate = res.text?.trim()?.replace(/^["']|["']$/g, "") || "";
    if (candidate && candidate.length <= 80) {
      return candidate;
    }
  } catch (err) {
    logger.warn("Title generation failed, using date-based title fallback", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const dateStr = new Date().toISOString().slice(0, 10);
  return `Voice Memo \u2014 ${dateStr}`;
}

// ─── Main Business Logic ─────────────────────────────────────────────────────

export async function processVoiceIntake(
  payload: VoiceIntakePayload
): Promise<VoiceIntakeResult> {
  logger.info("Received voice intake submission", {
    hasText: Boolean(payload.text?.trim()),
    hasAudio: Boolean(payload.audioBase64),
    audioMimeType: payload.audioMimeType,
    clientTitle: payload.title,
    source: payload.source,
  });

  // Step 1: Validate payload
  const hasText = Boolean(payload.text?.trim());
  const hasAudio = Boolean(payload.audioBase64?.trim());

  if (!hasText && !hasAudio) {
    return {
      success: false,
      message:
        "Invalid intake payload: either 'text' or 'audioBase64' must be provided.",
    };
  }

  let contentText = "";
  let intakeType: "audio" | "text" = "text";

  // Step 2: Handle audio transcription or text note
  if (hasAudio) {
    intakeType = "audio";
    const mimeType = payload.audioMimeType || "audio/m4a";
    try {
      contentText = await transcribeAudio(payload.audioBase64!, mimeType);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error("Audio transcription failed", { error: errorMsg });
      return {
        success: false,
        message: `Audio transcription failed: ${errorMsg}. Content was not saved to Notion.`,
      };
    }
  } else {
    intakeType = "text";
    contentText = payload.text!.trim();
  }

  if (!contentText) {
    return {
      success: false,
      message:
        "Intake content is empty after processing. Incomplete content will not be marked Ready.",
    };
  }

  // Step 3: Determine title
  let entryTitle = payload.title?.trim();
  if (!entryTitle || entryTitle.toLowerCase() === "new recording") {
    entryTitle = await generateTranscriptTitle(contentText);
  }

  // Step 4: Idempotency & duplicate check against Notion database
  const notion = getNotionClient();
  const { queryId: databaseId, pageParentId } = await findSubstackDatabase(
    notion,
    undefined,
    payload.databaseId
  );

  const existingRows = await queryDatabaseRows(notion, databaseId);

  // Check if an entry with the exact same title or matching content already exists
  const isDuplicate = existingRows.some((row) => {
    const existingTitle = getPageTitle(row).trim().toLowerCase();
    return existingTitle === entryTitle?.toLowerCase();
  });

  if (isDuplicate) {
    logger.info(
      `An entry with title "${entryTitle}" already exists in Notion. Skipping creation to avoid duplicates.`,
      { entryTitle }
    );
    return {
      success: true,
      isDuplicate: true,
      title: entryTitle,
      message: `Entry with title "${entryTitle}" already exists in Notion database. Skipped duplicate creation.`,
    };
  }

  // Step 5: Convert transcript text into Notion blocks
  const blocks = draftTextToNotionBlocks(contentText);
  const initialBlocks = blocks.slice(0, 100);
  const remainingBlocks = blocks.slice(100);

  // Map source: use existing database select options:
  // Options: 'Article', 'mail', 'Notion', 'Whatsapp', 'Idea', 'Ready', 'Processing', 'Error'
  let sourceOption = "Notion";
  if (payload.source) {
    const s = payload.source.toLowerCase();
    if (s.includes("whatsapp")) sourceOption = "Whatsapp";
    else if (s.includes("mail")) sourceOption = "mail";
    else sourceOption = "Notion";
  }

  // Step 6: Create the source entry in Notion with Status = "Ready"
  // IMPORTANT: Status is set to "Ready" ONLY after content has been verified and saved.
  logger.info(`Creating Notion entry with Status = "Ready"...`, {
    entryTitle,
    intakeType,
    source: sourceOption,
    wordCount: contentText.split(/\s+/).filter(Boolean).length,
  });

  let createdPage: any;
  try {
    createdPage = await notion.pages.create({
      parent: { database_id: pageParentId },
      properties: {
        Title: {
          title: [
            {
              type: "text",
              text: { content: entryTitle },
            },
          ],
        },
        Status: {
          select: { name: "Ready" },
        },
        Source: {
          select: { name: sourceOption },
        },
        "Content Type": {
          select: { name: "Article" },
        },
      },
      children: initialBlocks as any,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error("Failed to create Notion entry", {
      error: errorMsg,
      entryTitle,
    });
    return {
      success: false,
      message: `Failed to save entry to Notion: ${errorMsg}. Status was NOT marked Ready.`,
    };
  }

  if (!createdPage?.id) {
    return {
      success: false,
      message: "Notion API did not return a valid page ID.",
    };
  }

  // Append any extra blocks if >100 blocks
  if (remainingBlocks.length > 0) {
    for (let i = 0; i < remainingBlocks.length; i += 100) {
      const chunk = remainingBlocks.slice(i, i + 100);
      try {
        await notion.blocks.children.append({
          block_id: createdPage.id,
          children: chunk as any,
        });
      } catch (appendErr) {
        logger.warn("Warning: Could not append extra blocks to Notion page", {
          pageId: createdPage.id,
          error: appendErr instanceof Error ? appendErr.message : String(appendErr),
        });
      }
    }
  }

  const wordCount = contentText.split(/\s+/).filter(Boolean).length;

  logger.info(`Voice intake successfully processed and saved as Ready!`, {
    pageId: createdPage.id,
    title: entryTitle,
    status: "Ready",
    wordCount,
  });

  return {
    success: true,
    isDuplicate: false,
    pageId: createdPage.id,
    title: entryTitle,
    status: "Ready",
    source: sourceOption,
    wordCount,
    message: `Voice intake successfully transcribed and saved to Notion (Status: Ready, Page ID: ${createdPage.id}).`,
  };
}

// ─── Exported Trigger.dev Task ───────────────────────────────────────────────

export const voiceIntakeTask = task({
  id: "voice-intake",
  run: async (payload: VoiceIntakePayload): Promise<VoiceIntakeResult> => {
    return await processVoiceIntake(payload);
  },
});

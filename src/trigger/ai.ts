import { GoogleGenAI } from "@google/genai";
import { logger } from "@trigger.dev/sdk";
import {
  SUBSTACK_SYSTEM_PROMPT,
  WRITING_STYLE_PROFILE,
  buildDraftPrompt,
  FormatPromptInput,
} from "./prompts";

export interface GenerateDraftInput extends FormatPromptInput {
  model?: string;
}

export interface GenerateDraftOutput {
  draftText: string;
  model: string;
  wordCount: number;
}

// Helper: initialize the Google GenAI client securely using process.env
function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Missing GEMINI_API_KEY environment variable. Please make sure it is defined in your .env file."
    );
  }
  return new GoogleGenAI({ apiKey });
}

/**
 * Reusable AI editing function that sends raw material to Gemini and returns a structured Substack draft.
 */
export async function generateSubstackDraft(
  input: GenerateDraftInput
): Promise<GenerateDraftOutput> {
  const ai = getGeminiClient();
  const primaryModel = input.model || process.env.GEMINI_MODEL || "gemini-3.8-flash";
  const fallbackModel = "gemini-3.1-flash-lite";

  // Build the user prompt adhering to strict editorial instructions
  const userPrompt = buildDraftPrompt({
    title: input.title,
    body: input.body,
    source: input.source,
    contentType: input.contentType,
  });

  const generateWithModel = async (modelName: string): Promise<string> => {
    logger.info(`Sending raw content to Gemini (${modelName})...`, {
      title: input.title,
      model: modelName,
      bodyLength: input.body.length,
    });

    const response = await ai.models.generateContent({
      model: modelName,
      contents: userPrompt,
      config: {
        systemInstruction: `${SUBSTACK_SYSTEM_PROMPT}\n\n${WRITING_STYLE_PROFILE}`,
      },
    });

    const text = response.text?.trim() || "";
    if (!text) {
      throw new Error(`Empty response returned by Gemini model ${modelName}`);
    }
    return text;
  };

  let draftText = "";
  let modelUsed = primaryModel;

  try {
    draftText = await generateWithModel(primaryModel);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    // If the primary model experiences a temporary capacity spike (503), fall back automatically
    if (
      primaryModel !== fallbackModel &&
      (errorMsg.includes("503") || errorMsg.includes("UNAVAILABLE"))
    ) {
      logger.warn(
        `Primary model ${primaryModel} is experiencing temporary high demand. Falling back to ${fallbackModel}...`,
        { error: errorMsg }
      );
      draftText = await generateWithModel(fallbackModel);
      modelUsed = fallbackModel;
    } else {
      throw err;
    }
  }

  const wordCount = draftText.split(/\s+/).filter(Boolean).length;

  return {
    draftText,
    model: modelUsed,
    wordCount,
  };
}

#!/usr/bin/env node
/**
 * intakeServer.mjs
 *
 * Lightweight, secure HTTP intake server for iPhone Shortcuts (Voice Memos & Apple Notes).
 * Receives voice recordings or typed notes, transcribes audio via Gemini, and creates
 * a source page in Notion with Status = "Ready" for the Substack automation pipeline.
 *
 * Security:
 *  - Authenticated via pre-shared VOICE_INTAKE_TOKEN header (x-intake-token).
 *  - Never exposes Notion or Gemini API secrets to the iPhone Shortcut.
 *
 * Usage:
 *  npm run intake:server
 *  node scripts/intakeServer.mjs
 */

import http from "http";
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { env } from "process";
import { Client } from "@notionhq/client";
import { GoogleGenAI } from "@google/genai";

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

const PORT = parseInt(env.PORT || env.INTAKE_PORT || "3456", 10);
const VOICE_INTAKE_TOKEN = env.VOICE_INTAKE_TOKEN || env.VOICE_INTAKE_SECRET;
const NOTION_TOKEN = env.NOTION_TOKEN;
const GEMINI_API_KEY = env.GEMINI_API_KEY;

if (!NOTION_TOKEN) {
  console.error("❌  Missing NOTION_TOKEN in .env. Intake server cannot save to Notion.");
}
if (!GEMINI_API_KEY) {
  console.error("❌  Missing GEMINI_API_KEY in .env. Intake server cannot transcribe audio.");
}
if (!VOICE_INTAKE_TOKEN) {
  console.warn(
    "⚠️   WARNING: VOICE_INTAKE_TOKEN is not defined in .env.\n" +
      "    Using fallback token: 'substack-voice-token'.\n" +
      "    Please set VOICE_INTAKE_TOKEN in .env for production security."
  );
}

const ACTIVE_TOKEN = VOICE_INTAKE_TOKEN || "substack-voice-token";

// ─── 2. Notion & Gemini Helpers ───────────────────────────────────────────────

function getNotionClient() {
  return new Client({ auth: NOTION_TOKEN });
}

function getGeminiClient() {
  return new GoogleGenAI({ apiKey: GEMINI_API_KEY });
}

function extractRichText(richTextArray) {
  if (!Array.isArray(richTextArray)) return "";
  return richTextArray.map((item) => item.plain_text || "").join("");
}

function getPageTitle(page) {
  const props = page.properties || {};
  for (const prop of Object.values(props)) {
    if (prop?.type === "title" && Array.isArray(prop.title)) {
      const title = extractRichText(prop.title);
      if (title) return title;
    }
  }
  return "Untitled";
}

async function resolveSubstackDatabase(notion) {
  const databaseEnvId = env.NOTION_DATABASE_ID;
  if (databaseEnvId) {
    return { queryId: databaseEnvId, pageParentId: databaseEnvId };
  }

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

  if (!foundDb && matches.length > 0) {
    foundDb = matches[0];
  }

  if (!foundDb) {
    throw new Error("Could not find Substack database in Notion.");
  }

  const queryId = foundDb.id;
  const pageParentId =
    foundDb.parent?.type === "database_id" && foundDb.parent.database_id
      ? foundDb.parent.database_id
      : foundDb.id;

  return { queryId, pageParentId };
}

async function queryExistingPages(notion, databaseId) {
  const isDataSource = typeof notion.dataSources?.query === "function";
  const res = isDataSource
    ? await notion.dataSources.query({ data_source_id: databaseId, page_size: 100 })
    : await notion.databases.query({ database_id: databaseId, page_size: 100 });
  return res.results || [];
}

async function transcribeAudio(audioBase64, mimeType) {
  const ai = getGeminiClient();
  const modelName = env.GEMINI_MODEL || "gemini-3.8-flash";

  const transcriptionPrompt = `You are a high-fidelity audio transcriber. Transcribe the following spoken recording verbatim into clear, readable text.

CRITICAL INSTRUCTIONS:
1. Preserve the speaker's original meaning, exact phrasing, authentic voice, hesitations, and informal spoken style.
2. Do NOT summarize, sanitize, editorialize, or rewrite.
3. Do NOT add introductory or concluding remarks.
4. If a word or phrase is genuinely inaudible, mark it as [unclear] rather than guessing.
5. Format into natural paragraph breaks when the speaker shifts ideas.`;

  console.log(`🎙️  Transcribing audio via Gemini (${modelName}, mime: ${mimeType})...`);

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
          { text: transcriptionPrompt },
        ],
      },
    ],
  });

  const transcript = response.text?.trim() || "";
  if (!transcript) {
    throw new Error("Gemini returned an empty transcript. The recording may be silent or corrupt.");
  }
  return transcript;
}

async function generateTitleFromTranscript(transcriptText) {
  const firstLine = transcriptText.split("\n")[0].trim();
  if (firstLine.length > 5 && firstLine.length <= 60) {
    return firstLine.replace(/[.,:;!?]+$/, "");
  }

  try {
    const ai = getGeminiClient();
    const modelName = env.GEMINI_MODEL || "gemini-3.8-flash";
    const res = await ai.models.generateContent({
      model: modelName,
      contents: `Generate a short, natural 3 to 6 word title summarizing the central theme of this spoken note. Return ONLY the title text:\n\n${transcriptText.slice(
        0,
        1000
      )}`,
    });
    const candidate = res.text?.trim()?.replace(/^["']|["']$/g, "");
    if (candidate && candidate.length <= 80) return candidate;
  } catch (err) {
    console.warn("Title generation failed, using date fallback:", err.message);
  }

  return `Voice Memo \u2014 ${new Date().toISOString().slice(0, 10)}`;
}

function textToNotionBlocks(text) {
  const blocks = [];
  const paragraphs = text.split(/\r?\n\r?\n/);

  for (const para of paragraphs) {
    const cleanPara = para.trim();
    if (!cleanPara) continue;

    for (let i = 0; i < cleanPara.length; i += 2000) {
      blocks.push({
        object: "block",
        type: "paragraph",
        paragraph: {
          rich_text: [
            {
              type: "text",
              text: { content: cleanPara.slice(i, i + 2000) },
            },
          ],
        },
      });
    }
  }

  return blocks;
}

// ─── 3. Ingestion Pipeline ───────────────────────────────────────────────────

async function handleIntake({ text, audioBuffer, audioMimeType, title, source }) {
  let contentText = "";
  const isAudio = Boolean(audioBuffer && audioBuffer.length > 0);

  if (isAudio) {
    const base64 = audioBuffer.toString("base64");
    contentText = await transcribeAudio(base64, audioMimeType || "audio/m4a");
  } else if (text && text.trim()) {
    contentText = text.trim();
  } else {
    throw new Error("No text or audio content was received.");
  }

  let finalTitle = title?.trim();
  if (!finalTitle || finalTitle.toLowerCase() === "new recording") {
    finalTitle = await generateTitleFromTranscript(contentText);
  }

  const notion = getNotionClient();
  const { queryId, pageParentId } = await resolveSubstackDatabase(notion);

  // Duplicate check
  const existingRows = await queryExistingPages(notion, queryId);
  const isDuplicate = existingRows.some((row) => {
    return getPageTitle(row).trim().toLowerCase() === finalTitle.toLowerCase();
  });

  if (isDuplicate) {
    console.log(`⚠️  Duplicate detected: An entry titled "${finalTitle}" already exists in Notion.`);
    return {
      success: true,
      isDuplicate: true,
      title: finalTitle,
      message: `Entry with title "${finalTitle}" already exists in Notion. Skipped duplicate creation.`,
    };
  }

  // Convert content to blocks
  const blocks = textToNotionBlocks(contentText);

  // Map source: use existing select options
  let sourceOption = "Notion";
  if (source) {
    const s = source.toLowerCase();
    if (s.includes("whatsapp")) sourceOption = "Whatsapp";
    else if (s.includes("mail")) sourceOption = "mail";
    else sourceOption = "Notion";
  }

  console.log(`📝  Creating Notion page for "${finalTitle}" with Status = "Ready"...`);

  const createdPage = await notion.pages.create({
    parent: { database_id: pageParentId },
    properties: {
      Title: {
        title: [{ type: "text", text: { content: finalTitle } }],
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
    children: blocks.slice(0, 100),
  });

  if (blocks.length > 100) {
    for (let i = 100; i < blocks.length; i += 100) {
      await notion.blocks.children.append({
        block_id: createdPage.id,
        children: blocks.slice(i, i + 100),
      });
    }
  }

  const wordCount = contentText.split(/\s+/).filter(Boolean).length;
  console.log(`✅  Saved to Notion! Page ID: ${createdPage.id} | Words: ${wordCount}`);

  return {
    success: true,
    isDuplicate: false,
    pageId: createdPage.id,
    title: finalTitle,
    status: "Ready",
    wordCount,
    message: `Voice intake saved to Notion with Status: Ready (ID: ${createdPage.id})`,
  };
}

// ─── 4. HTTP Server ──────────────────────────────────────────────────────────

const MAX_BODY_SIZE = 25 * 1024 * 1024; // 25 MB max payload

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data, null, 2));
}

function authenticate(req) {
  const tokenHeader = req.headers["x-intake-token"] || req.headers["x-api-key"];
  if (tokenHeader === ACTIVE_TOKEN) return true;

  const authHeader = req.headers["authorization"] || "";
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7).trim() === ACTIVE_TOKEN) {
    return true;
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.searchParams.get("token") === ACTIVE_TOKEN) return true;

  return false;
}

const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, x-intake-token, Authorization",
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = parsedUrl.pathname;

  // Health check
  if (req.method === "GET" && (path === "/" || path === "/health")) {
    sendJson(res, 200, {
      status: "ok",
      server: "Substack Voice Intake Server",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  // Intake endpoint
  if (req.method === "POST" && (path === "/api/intake" || path === "/intake")) {
    if (!authenticate(req)) {
      console.warn("⛔  Unauthorized intake request received.");
      sendJson(res, 401, {
        error: "Unauthorized",
        message: "Invalid or missing x-intake-token header.",
      });
      return;
    }

    const contentType = (req.headers["content-type"] || "").toLowerCase();
    const contentLength = parseInt(req.headers["content-length"] || "0", 10);

    if (contentLength > MAX_BODY_SIZE) {
      sendJson(res, 413, {
        error: "Payload Too Large",
        message: `Maximum upload size is 25MB (received: ${(contentLength / (1024 * 1024)).toFixed(1)}MB).`,
      });
      return;
    }

    const chunks = [];
    let receivedBytes = 0;

    req.on("data", (chunk) => {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_BODY_SIZE) {
        res.destroy(new Error("Upload exceeded 25MB limit."));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", async () => {
      try {
        const bodyBuffer = Buffer.concat(chunks);
        let intakeParams = {
          title: parsedUrl.searchParams.get("title") || undefined,
          source: parsedUrl.searchParams.get("source") || "Voice Memo",
        };

        if (contentType.includes("application/json")) {
          const json = JSON.parse(bodyBuffer.toString("utf-8"));
          intakeParams.text = json.text;
          intakeParams.title = json.title || intakeParams.title;
          intakeParams.source = json.source || intakeParams.source;
          if (json.audioBase64) {
            intakeParams.audioBuffer = Buffer.from(json.audioBase64, "base64");
            intakeParams.audioMimeType = json.audioMimeType || "audio/m4a";
          }
        } else if (
          contentType.includes("audio/") ||
          contentType.includes("video/mp4") ||
          contentType.includes("application/octet-stream")
        ) {
          intakeParams.audioBuffer = bodyBuffer;
          intakeParams.audioMimeType = contentType.split(";")[0].trim() || "audio/m4a";
        } else if (contentType.includes("text/plain")) {
          intakeParams.text = bodyBuffer.toString("utf-8");
          intakeParams.source = "Apple Notes";
        } else if (contentType.includes("multipart/form-data")) {
          // Parse basic multipart without external dependency
          const boundaryMatch = contentType.match(/boundary=([^;]+)/i);
          if (boundaryMatch) {
            const boundary = boundaryMatch[1].trim().replace(/^["']|["']$/g, "");
            const parts = parseMultipartSimple(bodyBuffer, boundary);
            for (const part of parts) {
              if (part.name === "text") intakeParams.text = part.data.toString("utf-8");
              if (part.name === "title") intakeParams.title = part.data.toString("utf-8");
              if (part.name === "source") intakeParams.source = part.data.toString("utf-8");
              if (part.name === "audio" || part.name === "file" || part.filename) {
                intakeParams.audioBuffer = part.data;
                intakeParams.audioMimeType = part.contentType || "audio/m4a";
                if (!intakeParams.title && part.filename) {
                  intakeParams.title = part.filename.replace(/\.[^/.]+$/, "");
                }
              }
            }
          }
        }

        const result = await handleIntake(intakeParams);
        sendJson(res, 200, result);
      } catch (err) {
        console.error("❌  Intake processing error:", err.message);
        sendJson(res, 500, {
          success: false,
          error: err.message,
          message: "Failed to process intake. Content was not marked Ready.",
        });
      }
    });

    req.on("error", (err) => {
      console.error("Request stream error:", err.message);
      sendJson(res, 400, { error: err.message });
    });

    return;
  }

  sendJson(res, 404, { error: "Not Found", message: `Endpoint ${req.method} ${path} does not exist.` });
});

// Simple buffer multipart parser
function parseMultipartSimple(buffer, boundary) {
  const parts = [];
  const delimiter = Buffer.from(`--${boundary}`);
  let start = buffer.indexOf(delimiter);

  while (start !== -1) {
    start += delimiter.length;
    const nextStart = buffer.indexOf(delimiter, start);
    if (nextStart === -1) break;

    const partBuffer = buffer.slice(start, nextStart);
    start = nextStart;

    const headerEnd = partBuffer.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd === -1) continue;

    const headersStr = partBuffer.slice(0, headerEnd).toString("utf-8");
    let body = partBuffer.slice(headerEnd + 4);

    // Strip trailing \r\n
    if (body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10) {
      body = body.slice(0, body.length - 2);
    }

    const nameMatch = headersStr.match(/name="([^"]+)"/i);
    const filenameMatch = headersStr.match(/filename="([^"]+)"/i);
    const typeMatch = headersStr.match(/Content-Type:\s*([^\r\n]+)/i);

    parts.push({
      name: nameMatch ? nameMatch[1] : "",
      filename: filenameMatch ? filenameMatch[1] : undefined,
      contentType: typeMatch ? typeMatch[1].trim() : undefined,
      data: body,
    });
  }

  return parts;
}

server.listen(PORT, () => {
  console.log(`\n==================================================`);
  console.log(`🎙️   SUBSTACK VOICE INTAKE SERVER RUNNING`);
  console.log(`==================================================`);
  console.log(`Port:            ${PORT}`);
  console.log(`Endpoint:        POST http://localhost:${PORT}/api/intake`);
  console.log(`Auth Header:     x-intake-token: ${ACTIVE_TOKEN}`);
  console.log(`Max File Size:   25 MB`);
  console.log(`Gemini Model:    ${env.GEMINI_MODEL || "gemini-3.8-flash"}`);
  console.log(`==================================================\n`);
});

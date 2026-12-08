# From Voice to Draft

### A personal content automation system

A personal content operating system designed to make capturing ideas and publishing writing easier.

The goal is simple: **spend less time moving ideas between tools and more time developing those ideas into meaningful content.**

## The Problem

Working full-time leaves limited time for writing. Ideas can come up during work, commuting, or everyday activities, but capturing, organising, developing, and publishing them takes time.

I wanted to build a system that could help me move from having an idea to having a structured Substack draft without losing my original thoughts or writing voice.

## How It Works

The larger vision is:

**WhatsApp Voice Notes → Transcription → AI Processing → Notion → Substack Draft**

The system is being developed in stages.

### Current milestone: Notion to Substack

The current workflow connects Notion, AI processing, and Substack.

1. **Capture ideas in Notion:** Ideas and notes are stored in a structured workspace.
2. **Process with AI:** Gemini helps organise the ideas and turn them into a draft.
3. **Prepare the draft:** The generated content is prepared for Substack.

The intention is not to let AI replace my writing. It should help structure my thoughts while preserving my voice.

## Technology Stack

- **TypeScript / JavaScript** – application logic
- **Node.js** – runtime environment
- **Trigger.dev** – task execution and workflow orchestration
- **Notion API** – idea storage and content management
- **Google Gemini** – AI-powered content processing
- **Playwright** – browser automation for Substack

## Project Structure

```text
substack-automation/
│
├── scripts/
│   ├── fillSubstackDraft.mjs
│   └── intakeServer.mjs
│
├── src/
│   └── trigger/
│       ├── ai.ts
│       ├── generateDraft.ts
│       ├── notion.ts
│       ├── prepareSubstackDraft.ts
│       ├── prompts.ts
│       ├── scheduledDraftCheck.ts
│       └── voiceIntake.ts
│
├── .gitignore
├── package.json
├── package-lock.json
├── trigger.config.ts
└── tsconfig.json
```

## Development Roadmap

- [x] Set up the project and Trigger.dev.
- [x] Connect Notion to the content workflow.
- [x] Integrate AI-assisted draft generation.
- [x] Prepare content for Substack.
- [ ] Complete WhatsApp voice-note intake.
- [ ] Integrate transcription into the workflow.
- [ ] Connect the complete voice-to-draft pipeline.
- [ ] Improve reliability and error handling.

## What I'm Building Towards

A system where I can capture an idea wherever I am, have it processed and organised, and return to a structured draft when I'm ready to write.

This project is also part of my journey into workflow automation: learning how APIs, AI models, browser automation, and background tasks can work together to solve a real problem.

**The goal isn't to automate writing away. It's to make it easier to keep writing.**

---

*Project status: In development.*

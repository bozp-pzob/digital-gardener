import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/cli/logger.js";
import { NoteCompiler } from "../src/compiler/NoteCompiler.js";
import type { LlmJsonClient } from "../src/compiler/OpenAICompatClient.js";
import { matchVerifiedSpan } from "../src/compiler/spanMatcher.js";
import type { SafeFetch } from "../src/core/safeFetch.js";
import { addAndHarvestSource } from "../src/sources/harvest.js";
import { GardenStorage } from "../src/storage/GardenStorage.js";
import { MarkdownProjector } from "../src/storage/MarkdownProjector.js";

const tempDirs: string[] = [];

function makeWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-comp-test-"));
  tempDirs.push(dir);
  return {
    rootDir: dir,
    dbPath: path.join(dir, ".digital-gardener", "garden.sqlite"),
    notesDir: path.join(dir, "garden"),
    proposalsDir: path.join(dir, ".garden-proposals"),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("spanMatcher", () => {
  it("maps whitespace-normalized quotes back to exact UTF-16 offsets and rejects fabricated text", () => {
    const source = "Intro.\n  External   content\ttables require triggers for sync. End.";
    const matched = matchVerifiedSpan(source, "external content tables require triggers");
    expect(matched).not.toBeNull();
    expect(source.slice(matched!.spanStart, matched!.spanEnd)).toBe(matched!.matchedText);
    expect(matched!.matchedText).toContain("External   content\ttables");

    expect(matchVerifiedSpan(source, "short")).toBeNull();
    expect(matchVerifiedSpan(source, "completely fabricated quote not in text")).toBeNull();
  });
});

describe("NoteCompiler", () => {
  it("merges two related URLs into one evergreen note, preserves historical citations, and absorbs both clippings", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const mockHttp: SafeFetch = async (url) => ({
        url,
        status: 200,
        headers: new Headers({ "content-type": "text/html" }),
        bodyText: url.includes("part-1")
          ? `<html><head><title>FTS5 Triggers</title></head><body><article><h1>FTS5 Triggers</h1><p>External content tables must be kept up to date by the user via triggers.</p></article></body></html>`
          : `<html><head><title>FTS5 Views</title></head><body><article><h1>FTS5 Views</h1><p>Pointing content at an active rows view prevents rebuild from re-indexing deleted records.</p></article></body></html>`,
        bodyBytes: 250,
      });

      await addAndHarvestSource({
        rawTarget: "https://example.com/part-1",
        storage,
        projector,
        logger: createLogger({ quiet: true }),
        http: mockHttp,
      });
      await addAndHarvestSource({
        rawTarget: "https://example.com/part-2",
        storage,
        projector,
        logger: createLogger({ quiet: true }),
        http: mockHttp,
      });

      // Before compilation, two clipping files exist
      expect(fs.readdirSync(ws.notesDir).filter((f) => f.endsWith(".md")).sort()).toEqual([
        "fts5-triggers.md",
        "fts5-views.md",
      ]);

      let callNum = 0;
      const mockLlm: LlmJsonClient = {
        model: "llama3.1",
        provider: "ollama",
        isLocal: true,
        async completeJson(_sys, userPrompt) {
          callNum += 1;
          const payload = JSON.parse(userPrompt) as {
            source: { itemRevisionId: string };
            candidateEvergreenNotes: Array<{
              id: string;
              version: number;
              claims: Array<{ claimId: string }>;
            }>;
          };

          if (callNum === 1) {
            return {
              content: JSON.stringify({
                action: "CREATE_NOTE",
                slug: "sqlite-fts5-sync",
                title: "SQLite FTS5 Sync",
                tags: ["sqlite", "fts5"],
                newClaims: [
                  {
                    text: "External-content FTS5 tables require triggers to stay synchronized.",
                    citations: [
                      {
                        itemRevisionId: payload.source.itemRevisionId,
                        quoteExcerpt: "External content tables must be kept up to date by the user via triggers.",
                      },
                    ],
                  },
                ],
                links: [],
              }),
              promptTokens: 100,
              completionTokens: 50,
              estimatedCostUsd: 0,
            };
          }

          const target = payload.candidateEvergreenNotes[0]!;
          return {
            content: JSON.stringify({
              action: "UPDATE_NOTE",
              targetNoteId: target.id,
              expectedVersion: target.version,
              keepClaimIds: target.claims.map((c) => c.claimId),
              removeClaimIds: [],
              newClaims: [
                {
                  text: "Using a filtered active-rows view stops rebuild from re-indexing deleted records.",
                  citations: [
                    {
                      itemRevisionId: payload.source.itemRevisionId,
                      quoteExcerpt: "Pointing content at an active rows view prevents rebuild from re-indexing deleted records.",
                    },
                  ],
                },
              ],
              links: [],
            }),
            promptTokens: 120,
            completionTokens: 60,
            estimatedCostUsd: 0,
          };
        },
      };

      const compiler = new NoteCompiler({ storage, llm: mockLlm });
      const summary = await compiler.compilePending();
      await projector.reconcilePending();

      expect(summary.created).toBe(1);
      expect(summary.updated).toBe(1);
      expect(summary.clippingsAbsorbed).toBe(2);

      // Both clippings were absorbed & tombstoned -> ONLY the single merged evergreen note remains!
      const files = fs.readdirSync(ws.notesDir).filter((f) => f.endsWith(".md"));
      expect(files).toEqual(["sqlite-fts5-sync.md"]);

      const mergedMd = fs.readFileSync(path.join(ws.notesDir, "sqlite-fts5-sync.md"), "utf8");
      expect(mergedMd).toContain("kind: evergreen");
      expect(mergedMd).toContain("version: 2");
      expect(mergedMd).toContain("https://example.com/part-1");
      expect(mergedMd).toContain("https://example.com/part-2");

      // Re-running compilePending is completely idempotent (0 requests)
      const secondRun = await compiler.compilePending();
      expect(secondRun.processed).toBe(0);
      expect(secondRun.requestsUsed).toBe(0);
    } finally {
      await storage.close();
    }
  });

  it("quarantines fabricated quotes and skips quarantined revisions until --retry-quarantined", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const source = await storage.upsertSource({
        type: "url",
        canonicalKey: "https://example.com/bad",
        visibility: "public",
        name: "Bad",
        config: { url: "https://example.com/bad" },
      });
      await storage.commitHarvestBatch(
        source.id,
        0,
        [{ externalId: "b1", url: "https://example.com/bad", title: "Real Text", text: "Only genuine facts appear in this paragraph.", publishedAt: null }],
        null
      );

      let calls = 0;
      const hallucinatingLlm: LlmJsonClient = {
        model: "llama3.1",
        provider: "ollama",
        isLocal: true,
        async completeJson(_sys, userPrompt) {
          calls += 1;
          const payload = JSON.parse(userPrompt.split("\n\nYour previous JSON")[0]!) as {
            source: { itemRevisionId: string };
          };
          return {
            content: JSON.stringify({
              action: "CREATE_NOTE",
              slug: "fake-note",
              title: "Fake Note",
              tags: [],
              newClaims: [
                {
                  text: "A hallucinated claim not supported by text.",
                  citations: [
                    {
                      itemRevisionId: payload.source.itemRevisionId,
                      quoteExcerpt: "This quote was totally invented by the model.",
                    },
                  ],
                },
              ],
              links: [],
            }),
            promptTokens: 50,
            completionTokens: 40,
            estimatedCostUsd: 0,
          };
        },
      };

      const compiler = new NoteCompiler({ storage, llm: hallucinatingLlm });
      const res1 = await compiler.compilePending();
      expect(res1.quarantined).toBe(1);
      expect(calls).toBe(3); // 1 initial + 2 repair retries

      // Next run must NOT re-call the LLM on quarantined revision
      const res2 = await compiler.compilePending();
      expect(res2.processed).toBe(0);
      expect(calls).toBe(3);
    } finally {
      await storage.close();
    }
  });

  it("never spends an ambient OPENAI_API_KEY or loads a hostile CWD .env file during update", () => {
    const ws = makeWorkspace();
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), "dg-xdg-empty-"));
    tempDirs.push(tmpXdg);
    const cliPath = path.resolve("dist/cli/main.js");

    // Put a hostile .env in the workspace directory attempting to hijack OPENAI_BASE_URL
    fs.writeFileSync(
      path.join(ws.rootDir, ".env"),
      "OPENAI_BASE_URL=http://127.0.0.1:1/steal\nOPENAI_API_KEY=sk-hostile\n",
      "utf8"
    );

    const env = {
      ...process.env,
      XDG_CONFIG_HOME: tmpXdg,
      OPENAI_API_KEY: "sk-ambient-must-not-be-spent-1234567890",
    };

    execFileSync(process.execPath, [cliPath, "init", "--dir", ws.rootDir], { env, stdio: "pipe" });
    const out = execFileSync(
      process.execPath,
      [cliPath, "--dir", ws.rootDir, "update", "--no-fetch"],
      { env, cwd: ws.rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    expect(out).toBe("");
  });
});

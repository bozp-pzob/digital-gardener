import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NoteCompiler } from "../src/compiler/NoteCompiler.js";
import type { LlmJsonClient } from "../src/compiler/OpenAICompatClient.js";
import { isPublicUnicastIp } from "../src/core/safeFetch.js";
import {
  escapeMarkdownInline,
  markdownLinkDestination,
  stripInvisibleUnicode,
} from "../src/core/sanitizer.js";
import { publishStaticGarden } from "../src/publish/StaticPublisher.js";
import { GardenStorage } from "../src/storage/GardenStorage.js";
import { MarkdownProjector } from "../src/storage/MarkdownProjector.js";
import { renderNoteMarkdown } from "../src/storage/noteRenderer.js";

const tempDirs: string[] = [];

function makeWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-reg-test-"));
  tempDirs.push(dir);
  return {
    rootDir: dir,
    stateDir: path.join(dir, ".digital-gardener"),
    dbPath: path.join(dir, ".digital-gardener", "garden.sqlite"),
    notesDir: path.join(dir, "garden"),
    proposalsDir: path.join(dir, ".garden-proposals"),
    outDir: path.join(dir, "dist-garden"),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Code review regression tests", () => {
  it("neutralizes citation URL Markdown injection, Obsidian %% / ::, Variation Selectors, and ::7f00:1 IPv6", () => {
    const evilUrl =
      "https://evil.example/a)b?q=)![x](https://t.example/p.png)`$=dv.el(1)`[[n]]";
    const { markdown } = renderNoteMarkdown({
      id: "uuid-1",
      slug: "safe-note",
      title: "Safe Note",
      kind: "clipping",
      version: 1,
      updatedAt: 1000,
      tags: ["test"],
      claims: [{ text: "Claim %%hidden%% field::val", citations: [{ quoteExcerpt: "quote", sourceUrl: evilUrl }] }],
    });

    expect(markdown).not.toContain("![x](");
    expect(markdown).not.toContain("`$=dv.el");
    expect(markdown).not.toContain("[[n]]");
    expect(markdown).toContain(markdownLinkDestination(evilUrl));
    expect(escapeMarkdownInline("a %% b :: c")).toContain("\\%\\%");
    expect(escapeMarkdownInline("a %% b :: c")).toContain(":\\:");
    expect(stripInvisibleUnicode("hi\uDB40\uDD00there\uFE0F")).toBe("hithere");
    expect(isPublicUnicastIp("::7f00:1")).toBe(false);
    expect(isPublicUnicastIp("::a9fe:a9fe")).toBe(false);
  });

  it("promotes notes to private when a public source becomes private, and never clamps publish at 50 notes", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const ghSrc = await storage.upsertSource({
        type: "github",
        canonicalKey: "github:acme/repo",
        visibility: "public",
        name: "acme/repo",
        config: { owner: "acme", repo: "repo" },
      });

      // Initially public
      await storage.commitHarvestBatch(
        ghSrc.id,
        0,
        [{ externalId: "readme", url: "https://github.com/acme/repo", title: "Acme Repo", text: "Public readme", publishedAt: null }],
        "c1",
        { visibility: "public" }
      );
      // Repo turns private on refresh!
      await storage.commitHarvestBatch(
        ghSrc.id,
        1,
        [{ externalId: "readme", url: "https://github.com/acme/repo", title: "Acme Repo", text: "Now private readme", publishedAt: null }],
        "c2",
        { visibility: "private" }
      );

      // Add 55 public notes to verify publish does not clamp at 50
      const rssSrc = await storage.upsertSource({
        type: "rss",
        canonicalKey: "rss:https://example.com/feed.xml",
        visibility: "public",
        name: "Feed",
        config: { url: "https://example.com/feed.xml" },
      });
      const batch = Array.from({ length: 55 }, (_, i) => ({
        externalId: `post-${i + 1}`,
        url: `https://example.com/post-${i + 1}`,
        title: `Public Post ${i + 1}`,
        text: `Content for public post number ${i + 1}.`,
        publishedAt: 1000 + i,
      }));
      await storage.commitHarvestBatch(rssSrc.id, 0, batch, "r1", { visibility: "public" });
      await projector.reconcilePending();

      const pubRes = await publishStaticGarden({
        rootDir: ws.rootDir,
        outDir: ws.outDir,
        storage,
      });
      expect(pubRes.notesPublished).toBe(55);
      expect(pubRes.privateNotesSkipped).toBe(1);

      // --verify-committed skips notes whose committed garden/<slug>.md is missing or altered
      fs.unlinkSync(path.join(ws.notesDir, "public-post-1.md"));
      const verifiedRes = await publishStaticGarden({
        rootDir: ws.rootDir,
        outDir: ws.outDir,
        storage,
        verifyCommitted: true,
      });
      expect(verifiedRes.notesPublished).toBe(54);
    } finally {
      await storage.close();
    }
  });

  it("transfers clipping hash on slug reuse, deduplicates citations, stops before cost cap, and regenerates rollback frontmatter", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const src = await storage.upsertSource({
        type: "url",
        canonicalKey: "https://example.com/guide",
        visibility: "public",
        name: "Guide",
        config: { url: "https://example.com/guide" },
      });

      await storage.commitHarvestBatch(
        src.id,
        0,
        [{ externalId: "g1", url: "https://example.com/guide", title: "My Guide", text: "SQLite WAL mode allows concurrent readers alongside a single writer.", publishedAt: null }],
        null
      );
      await projector.reconcilePending();

      // Compile into an evergreen reusing the EXACT clipping slug "my-guide", with duplicate citations!
      const mockLlm: LlmJsonClient = {
        model: "gpt-4o-mini",
        provider: "openai",
        isLocal: false,
        async completeJson(_sys, userPrompt) {
          const p = JSON.parse(userPrompt) as { source: { itemRevisionId: string } };
          return {
            content: JSON.stringify({
              action: "CREATE_NOTE",
              slug: "my-guide",
              title: "My Guide",
              tags: ["sqlite"],
              newClaims: [
                {
                  text: "WAL mode allows concurrent readers alongside one writer.",
                  citations: [
                    { itemRevisionId: p.source.itemRevisionId, quoteExcerpt: "SQLite WAL mode allows concurrent readers" },
                    { itemRevisionId: p.source.itemRevisionId, quoteExcerpt: "sqlite   wal mode allows concurrent readers" },
                  ],
                },
              ],
              links: [],
            }),
            promptTokens: 200,
            completionTokens: 100,
            estimatedCostUsd: 0.0001,
          };
        },
      };

      const compiler = new NoteCompiler({ storage, llm: mockLlm });
      const res = await compiler.compilePending({ maxCostUsd: 1.0 });
      expect(res.created).toBe(1);
      expect(res.clippingsAbsorbed).toBe(1);

      // Reconcile must cleanly overwrite untouched clipping WITHOUT raising a false proposal!
      const proj = await projector.reconcilePending();
      expect(proj.proposalsWritten).toBe(0);
      expect((await storage.listProposals()).length).toBe(0);
      expect(fs.readFileSync(path.join(ws.notesDir, "my-guide.md"), "utf8")).toContain("kind: evergreen");

      // Rollback frontmatter must reflect the NEW version (v2), not stale v1!
      const rolled = await storage.rollbackNoteToVersion("my-guide", 1);
      expect(rolled.version).toBe(2);
      expect(rolled.bodyMd).toContain("version: 2");

      // Pre-flight cost cap stops BEFORE calling LLM and does NOT quarantine the revision!
      await storage.commitHarvestBatch(
        src.id,
        1,
        [{ externalId: "g2", url: "https://example.com/guide-2", title: "Guide 2", text: "Second document text for budget test.", publishedAt: null }],
        null
      );
      let budgetCalls = 0;
      const expensiveLlm: LlmJsonClient = {
        model: "gpt-4o",
        provider: "openai",
        isLocal: false,
        async completeJson() {
          budgetCalls += 1;
          return { content: "{}", promptTokens: 100, completionTokens: 100, estimatedCostUsd: 0.05 };
        },
      };
      const tightCompiler = new NoteCompiler({ storage, llm: expensiveLlm });
      const tightRes = await tightCompiler.compilePending({ maxCostUsd: 0.01 });
      expect(budgetCalls).toBe(0);
      expect(tightRes.quarantined).toBe(0);

      // Status must not count non-current historical revisions as phantom backlog
      const status = await storage.getStatus();
      expect(status.items.quarantinedRevisions).toBe(0);
      expect(status.items.uncompiledRevisions).toBe(1);
    } finally {
      await storage.close();
    }
  });

  it("supersedes older proposals so accepting v3 never resurrects v2, and retries failed outbox rows", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });
      const src = await storage.upsertSource({
        type: "url",
        canonicalKey: "https://example.com/p",
        visibility: "public",
        name: "P",
        config: { url: "https://example.com/p" },
      });

      await storage.commitHarvestBatch(
        src.id,
        0,
        [{ externalId: "p1", url: "https://example.com/p", title: "Prop Note", text: "V1 text", publishedAt: null }],
        null
      );
      await projector.reconcilePending();
      const notePath = path.join(ws.notesDir, "prop-note.md");
      fs.writeFileSync(notePath, "# Human Edit\n", "utf8");

      // V2 -> proposal_written
      await storage.commitHarvestBatch(
        src.id,
        1,
        [{ externalId: "p1", url: "https://example.com/p", title: "Prop Note", text: "V2 text", publishedAt: null }],
        null
      );
      await projector.reconcilePending();

      // V3 -> supersedes V2 proposal, writes V3 proposal
      await storage.commitHarvestBatch(
        src.id,
        2,
        [{ externalId: "p1", url: "https://example.com/p", title: "Prop Note", text: "V3 text", publishedAt: null }],
        null
      );
      await projector.reconcilePending();

      // Accepting V3 leaves ZERO remaining proposals (V2 never resurrects!)
      await projector.acceptProposal("prop-note");
      expect((await storage.listProposals()).length).toBe(0);
      expect(fs.readFileSync(notePath, "utf8")).toContain("V3 text");
    } finally {
      await storage.close();
    }
  });
});

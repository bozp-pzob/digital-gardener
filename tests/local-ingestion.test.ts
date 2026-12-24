import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/cli/logger.js";
import { getGardenPaths, writeProjectConfig } from "../src/core/config.js";
import { publishStaticGarden } from "../src/publish/StaticPublisher.js";
import { addAndHarvestSource, refreshActiveSources } from "../src/sources/harvest.js";
import { startLocalWatcher, type LocalWatchSyncEvent } from "../src/sources/LocalWatcher.js";
import { GardenStorage } from "../src/storage/GardenStorage.js";
import { MarkdownProjector } from "../src/storage/MarkdownProjector.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Generates a valid, standards-compliant minimal PDF 1.4 binary with a Title and one line of text.
 */
function createMinimalPdfBuffer(title: string, bodyText: string): Buffer {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${esc(bodyText)}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `6 0 obj\n<< /Title (${esc(title)}) /Author (Digital Gardener Test) >>\nendobj\n`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("V2.1 Local-First Ingestion", () => {
  it("ingests Markdown, TXT, JSON, CSV, and PDF recursively as private-by-default and excludes them from publish", async () => {
    const workspace = makeTempDir("dg-local-ws-");
    const docsDir = makeTempDir("dg-local-docs-");
    const subDir = path.join(docsDir, "research");
    fs.mkdirSync(subDir, { recursive: true });

    fs.writeFileSync(
      path.join(docsDir, "guide.md"),
      "---\ntitle: Local Architecture Guide\ntags: [architecture, local-first]\n---\n\n# Ignored H1\n\nSQLite WAL mode keeps local reads fast and atomic.\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(docsDir, "notes.txt"),
      "Plaintext scratchpad covering offline indexing guarantees and zero-key workflows.\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(docsDir, "metrics.json"),
      JSON.stringify({ title: "Latency Benchmarks", p50Ms: 1.4, p99Ms: 4.8, engine: "FTS5" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(subDir, "experiments.csv"),
      'experiment,outcome,notes\nfts5-trigram,pass,"Handles substring queries cleanly"\nwal-checkpoint,pass,"Bounded write latency"\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(subDir, "whitepaper.pdf"),
      createMinimalPdfBuffer("Offline Knowledge Paper", "Deterministic PDF ingestion enables offline citation search."),
    );

    const paths = getGardenPaths(workspace);
    writeProjectConfig(workspace, { id: "local/test", title: "Local Test Garden" });
    const storage = new GardenStorage(paths.dbPath);
    await storage.open();
    const logger = createLogger({ silent: true });
    const projector = new MarkdownProjector({
      storage,
      notesDir: paths.notesDir,
      proposalsDir: paths.proposalsDir,
      logger,
    });

    try {
      const res = await addAndHarvestSource({
        rawTarget: docsDir,
        storage,
        projector,
        logger,
        workspaceRoot: workspace,
      });

      expect(res.source.type).toBe("local");
      expect(res.source.visibility).toBe("private");
      expect(res.harvest.newItems).toBe(5);
      expect(res.harvest.newRevisions).toBe(5);
      expect(res.projection.applied).toBe(5);

      // Search across all five ingested formats offline via FTS5
      expect((await storage.search("atomic", { scope: "notes" })).length).toBeGreaterThan(0);
      expect((await storage.search("scratchpad", { scope: "notes" })).length).toBeGreaterThan(0);
      expect((await storage.search("Latency Benchmarks", { scope: "notes" })).length).toBeGreaterThan(0);
      expect((await storage.search("fts5-trigram", { scope: "notes" })).length).toBeGreaterThan(0);
      expect((await storage.search("Deterministic PDF ingestion", { scope: "notes" })).length).toBeGreaterThan(0);

      // Private-by-default: publish MUST exclude all 5 local notes
      const pub = await publishStaticGarden({
        rootDir: workspace,
        outDir: path.join(workspace, "dist-garden"),
        storage,
      });
      expect(pub.notesPublished).toBe(0);
      expect(pub.privateNotesSkipped).toBe(5);

      // Explicit --public opt-in on a separate single file makes that file publishable
      const publicFile = path.join(makeTempDir("dg-pub-file-"), "public-memo.md");
      fs.writeFileSync(publicFile, "# Public Memo\n\nShared intentionally with --public.\n", "utf8");
      const pubRes = await addAndHarvestSource({
        rawTarget: publicFile,
        storage,
        projector,
        logger,
        workspaceRoot: workspace,
        visibility: "public",
      });
      expect(pubRes.source.visibility).toBe("public");

      const pub2 = await publishStaticGarden({
        rootDir: workspace,
        outDir: path.join(workspace, "dist-garden-2"),
        storage,
      });
      expect(pub2.notesPublished).toBe(1);
      expect(pub2.privateNotesSkipped).toBe(5);
    } finally {
      await storage.close();
    }
  });

  it("supports Obsidian vaults, frontmatter/inline tags, wikilinks, and .gardenignore rules", async () => {
    const workspace = makeTempDir("dg-obsidian-ws-");
    const vaultDir = makeTempDir("dg-obsidian-vault-");

    fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, ".trash"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "drafts"), { recursive: true });

    fs.writeFileSync(path.join(vaultDir, ".obsidian", "workspace.json"), '{"active": true}', "utf8");
    fs.writeFileSync(path.join(vaultDir, ".trash", "removed.md"), "# Deleted Note\n\nShould never ingest.\n", "utf8");
    fs.writeFileSync(path.join(vaultDir, ".gardenignore"), "drafts/*\n!drafts/keep.md\n*.secret.txt\n", "utf8");
    fs.writeFileSync(path.join(vaultDir, "drafts", "wip.md"), "# Secret Draft\n\nIgnored by .gardenignore.\n", "utf8");
    fs.writeFileSync(path.join(vaultDir, "drafts", "keep.md"), "# Kept Draft\n\nUnignored explicitly via negation rule.\n", "utf8");
    fs.writeFileSync(path.join(vaultDir, "credentials.secret.txt"), "Never ingest ignored files.\n", "utf8");

    fs.writeFileSync(
      path.join(vaultDir, "zettelkasten.md"),
      [
        "---",
        "title: Evergreen Zettelkasten",
        "tags:",
        "  - pkm",
        "  - Obsidian",
        "aliases:",
        "  - ZK Notes",
        "---",
        "",
        "Links to [[Atomic Notes|atomic note taking]] and embeds ![[Diagram Overview]].",
        "%% private obsidian comment should be stripped %%",
        "Inline tag #knowledge-graph belongs to this vault note.",
        "",
      ].join("\n"),
      "utf8"
    );

    const paths = getGardenPaths(workspace);
    const storage = new GardenStorage(paths.dbPath);
    await storage.open();
    const logger = createLogger({ silent: true });
    const projector = new MarkdownProjector({
      storage,
      notesDir: paths.notesDir,
      proposalsDir: paths.proposalsDir,
      logger,
    });

    try {
      const res = await addAndHarvestSource({
        rawTarget: vaultDir,
        storage,
        projector,
        logger,
        workspaceRoot: workspace,
      });

      expect(res.harvest.newItems).toBe(2);
      const notes = await storage.listNotes();
      expect(notes).toHaveLength(2);
      const note = notes.find((n) => n.title === "Evergreen Zettelkasten")!;
      expect(note).toBeDefined();
      expect(notes.some((n) => n.title === "Kept Draft")).toBe(true);
      expect(note.tags).toEqual(expect.arrayContaining(["clipping", "pkm", "obsidian", "knowledge-graph"]));
      expect(note.bodyMd).toContain("atomic note taking");
      expect(note.bodyMd).not.toContain("private obsidian comment");

      // Ignored files must not be searchable
      expect(await storage.search("Should never ingest", { scope: "all" })).toHaveLength(0);
      expect(await storage.search("Secret Draft", { scope: "all" })).toHaveLength(0);
      expect(await storage.search("Never ingest ignored files", { scope: "all" })).toHaveLength(0);
    } finally {
      await storage.close();
    }
  });

  it("handles content hashing, deduplication, A->B->A reversions, and deleted local files cleanly", async () => {
    const workspace = makeTempDir("dg-delta-ws-");
    const docsDir = makeTempDir("dg-delta-docs-");
    const docA = path.join(docsDir, "alpha.md");
    const docB = path.join(docsDir, "beta.txt");

    fs.writeFileSync(docA, "# Alpha\n\nVersion A content.\n", "utf8");
    fs.writeFileSync(docB, "Beta temporary file.\n", "utf8");

    const paths = getGardenPaths(workspace);
    const storage = new GardenStorage(paths.dbPath);
    await storage.open();
    const logger = createLogger({ silent: true });
    const projector = new MarkdownProjector({
      storage,
      notesDir: paths.notesDir,
      proposalsDir: paths.proposalsDir,
      logger,
    });

    try {
      const first = await addAndHarvestSource({
        rawTarget: docsDir,
        storage,
        projector,
        logger,
        workspaceRoot: workspace,
      });
      expect(first.harvest.newRevisions).toBe(2);

      // Unchanged refresh -> 0 new revisions
      const noop = await refreshActiveSources({ storage, projector, logger, workspaceRoot: workspace });
      expect(noop.totalNewRevisions).toBe(0);
      expect(noop.totalDeletedClippings).toBe(0);

      // Edit A -> B
      fs.writeFileSync(docA, "# Alpha\n\nVersion B updated content.\n", "utf8");
      const edit1 = await refreshActiveSources({ storage, projector, logger, workspaceRoot: workspace });
      expect(edit1.totalNewRevisions).toBe(1);
      expect((await storage.getNoteBySlugOrId("alpha"))?.bodyMd).toContain("Version B updated content");

      // Revert B -> A (must create revision 3 and restore content)
      fs.writeFileSync(docA, "# Alpha\n\nVersion A content.\n", "utf8");
      const revert = await refreshActiveSources({ storage, projector, logger, workspaceRoot: workspace });
      expect(revert.totalNewRevisions).toBe(1);
      const alphaNote = await storage.getNoteBySlugOrId("alpha");
      expect(alphaNote?.version).toBe(3);
      expect(alphaNote?.bodyMd).toContain("Version A content");

      // Delete beta.txt -> clipping soft-deleted and file removed from ./garden/
      expect(fs.existsSync(path.join(paths.notesDir, "beta.md"))).toBe(true);
      fs.unlinkSync(docB);
      const del = await refreshActiveSources({ storage, projector, logger, workspaceRoot: workspace });
      expect(del.totalDeletedClippings).toBe(1);
      expect(await storage.getNoteBySlugOrId("beta")).toBeNull();
      expect(fs.existsSync(path.join(paths.notesDir, "beta.md"))).toBe(false);
    } finally {
      await storage.close();
    }
  });

  it("blocks symlink escapes, symlink loops, binary files, and self-ingestion of ./garden/", async () => {
    const workspace = makeTempDir("dg-sec-ws-");
    const docsDir = makeTempDir("dg-sec-docs-");
    const outsideDir = makeTempDir("dg-sec-outside-");

    fs.writeFileSync(path.join(outsideDir, "secret.md"), "# Secret Outside\n\nSensitive secret.\n", "utf8");
    fs.writeFileSync(path.join(docsDir, "safe.md"), "# Safe Doc\n\nInside the root.\n", "utf8");
    fs.writeFileSync(path.join(docsDir, "binary.txt"), Buffer.from([0x00, 0x01, 0x02, 0x41, 0x00]));

    // Symlink escaping docsDir and cyclic symlink inside docsDir
    fs.symlinkSync(path.join(outsideDir, "secret.md"), path.join(docsDir, "escaped.md"));
    fs.symlinkSync(docsDir, path.join(docsDir, "loop-dir"));

    const paths = getGardenPaths(workspace);
    fs.mkdirSync(paths.notesDir, { recursive: true });
    const storage = new GardenStorage(paths.dbPath);
    await storage.open();
    const logger = createLogger({ silent: true });
    const projector = new MarkdownProjector({
      storage,
      notesDir: paths.notesDir,
      proposalsDir: paths.proposalsDir,
      logger,
    });

    try {
      const res = await addAndHarvestSource({
        rawTarget: docsDir,
        storage,
        projector,
        logger,
        workspaceRoot: workspace,
      });

      expect(res.harvest.newItems).toBe(1);
      expect((await storage.listNotes()).map((n) => n.slug)).toEqual(["safe-doc"]);
      expect(await storage.search("Sensitive secret", { scope: "all" })).toHaveLength(0);

      // Refuses ingesting ./garden/ itself
      await expect(
        addAndHarvestSource({
          rawTarget: paths.notesDir,
          storage,
          projector,
          logger,
          workspaceRoot: workspace,
        })
      ).rejects.toThrow(/managed directory/i);
    } finally {
      await storage.close();
    }
  });

  it("incrementally watches local directories for file additions and edits", async () => {
    const workspace = makeTempDir("dg-watch-ws-");
    const docsDir = makeTempDir("dg-watch-docs-");
    fs.writeFileSync(path.join(docsDir, "seed.md"), "# Seed Note\n\nInitial watch content.\n", "utf8");

    const paths = getGardenPaths(workspace);
    const storage = new GardenStorage(paths.dbPath);
    await storage.open();
    const logger = createLogger({ silent: true });
    const projector = new MarkdownProjector({
      storage,
      notesDir: paths.notesDir,
      proposalsDir: paths.proposalsDir,
      logger,
    });

    try {
      await addAndHarvestSource({
        rawTarget: docsDir,
        storage,
        projector,
        logger,
        workspaceRoot: workspace,
      });

      const syncEvents: LocalWatchSyncEvent[] = [];
      let resolveFirstEvent: (() => void) | null = null;
      const firstEventPromise = new Promise<void>((resolve) => {
        resolveFirstEvent = resolve;
      });

      const watcher = await startLocalWatcher({
        storage,
        projector,
        logger,
        workspaceRoot: workspace,
        debounceMs: 50,
        onSync: (ev) => {
          syncEvents.push(ev);
          resolveFirstEvent?.();
        },
      });

      try {
        // Trigger real filesystem write event
        fs.writeFileSync(
          path.join(docsDir, "live-update.md"),
          "# Live Update\n\nCaptured automatically by incremental watcher.\n",
          "utf8"
        );

        await Promise.race([
          firstEventPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("Timed out waiting for watcher sync event")), 5000)
          ),
        ]);

        expect(syncEvents.length).toBeGreaterThan(0);
        const liveNote = await storage.getNoteBySlugOrId("live-update");
        expect(liveNote).not.toBeNull();
        expect(liveNote?.bodyMd).toContain("Captured automatically by incremental watcher");
        expect(fs.existsSync(path.join(paths.notesDir, "live-update.md"))).toBe(true);
      } finally {
        await watcher.stop();
      }
    } finally {
      await storage.close();
    }
  });

  it("runs compiled CLI init -> add <localDir> -> status -> search -> watch --once end to end", async () => {
    const workspace = makeTempDir("dg-cli-local-ws-");
    const docsDir = makeTempDir("dg-cli-local-docs-");
    fs.writeFileSync(
      path.join(docsDir, "handbook.md"),
      "# Team Handbook\n\nOffline CLI ingestion works without any API keys.\n",
      "utf8"
    );

    const cliEntry = path.resolve("dist/cli/main.js");
    const env = { ...process.env };
    delete env.OPENAI_API_KEY;
    delete env.OPENROUTER_API_KEY;

    await execFileAsync(process.execPath, [cliEntry, "--dir", workspace, "init"], { env });
    await execFileAsync(process.execPath, [cliEntry, "--dir", workspace, "add", docsDir], { env });

    const statusOut = await execFileAsync(process.execPath, [cliEntry, "--dir", workspace, "status", "--json"], {
      env,
    });
    const status = JSON.parse(statusOut.stdout);
    expect(status.sources.byType.local).toBe(1);
    expect(status.notes.clippings).toBe(1);

    const searchOut = await execFileAsync(
      process.execPath,
      [cliEntry, "--dir", workspace, "search", "Offline CLI ingestion", "--json"],
      { env }
    );
    const hits = JSON.parse(searchOut.stdout);
    expect(hits.length).toBeGreaterThan(0);

    // Modify file and run watch --once
    fs.writeFileSync(
      path.join(docsDir, "handbook.md"),
      "# Team Handbook\n\nUpdated handbook via watch --once.\n",
      "utf8"
    );
    await execFileAsync(process.execPath, [cliEntry, "--dir", workspace, "watch", "--once"], { env });

    const searchOut2 = await execFileAsync(
      process.execPath,
      [cliEntry, "--dir", workspace, "search", "watch --once", "--json"],
      { env }
    );
    expect(JSON.parse(searchOut2.stdout).length).toBeGreaterThan(0);
  });
});

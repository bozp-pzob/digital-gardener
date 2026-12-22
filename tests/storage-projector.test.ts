import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GardenStorage } from "../src/storage/GardenStorage.js";
import { MarkdownProjector } from "../src/storage/MarkdownProjector.js";
import { sha256Text } from "../src/storage/noteRenderer.js";

const tempDirs: string[] = [];

function makeWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-store-test-"));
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

describe("GardenStorage hardened invariants", () => {
  it("enforces append-only revisions (even against INSERT OR REPLACE), NULL PK rejection, and A->B->A reversions", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const db = storage.getRawDbForTesting();

      // NULL TEXT PK rejected
      await expect(
        db.run(
          "INSERT INTO sources (id, type, canonical_key, name, config_json, created_at) VALUES (NULL, 'url', 'https://x', 'x', '{}', 1)"
        )
      ).rejects.toThrow();

      const source = await storage.upsertSource({
        type: "url",
        canonicalKey: "https://example.com/doc",
        visibility: "public",
        name: "Doc",
        config: { url: "https://example.com/doc" },
      });

      // Sequence A -> B -> A must produce 3 revisions
      const r1 = await storage.commitHarvestBatch(
        source.id,
        0,
        [{ externalId: "doc-1", url: "https://example.com/doc", title: "Doc", text: "Alpha content", publishedAt: null }],
        "c1"
      );
      expect(r1.newRevisions).toBe(1);

      const rDup = await storage.commitHarvestBatch(
        source.id,
        1,
        [{ externalId: "doc-1", url: "https://example.com/doc", title: "Doc", text: "Alpha content", publishedAt: null }],
        "c2"
      );
      expect(rDup.newRevisions).toBe(0);
      expect(rDup.unchangedItems).toBe(1);

      const r2 = await storage.commitHarvestBatch(
        source.id,
        2,
        [{ externalId: "doc-1", url: "https://example.com/doc", title: "Doc", text: "Beta content", publishedAt: null }],
        "c3"
      );
      expect(r2.newRevisions).toBe(1);

      const r3 = await storage.commitHarvestBatch(
        source.id,
        3,
        [{ externalId: "doc-1", url: "https://example.com/doc", title: "Doc", text: "Alpha content", publishedAt: null }],
        "c4"
      );
      expect(r3.newRevisions).toBe(1);

      // Out-of-order stale cursor generation rejected
      await expect(storage.commitHarvestBatch(source.id, 2, [], "stale")).rejects.toThrow(
        /Concurrent harvest conflict/
      );

      const revCount = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM item_revisions");
      expect(revCount?.c).toBe(3);

      // INSERT OR REPLACE on append-only item_revisions blocked by PRAGMA recursive_triggers=ON
      const firstRev = await db.get<any>("SELECT * FROM item_revisions LIMIT 1");
      await expect(
        db.run(
          "INSERT OR REPLACE INTO item_revisions (id, item_id, revision_seq, content_hash, title, sanitized_text, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          firstRev.id,
          firstRev.item_id,
          firstRev.revision_seq,
          firstRev.content_hash,
          firstRev.title,
          "TAMPERED",
          999
        )
      ).rejects.toThrow(/append-only/);

      // View-backed FTS5 rebuild excludes soft-deleted notes
      const note = await storage.getNoteBySlugOrId("doc");
      expect(note).not.toBeNull();
      expect((await storage.search("Alpha", { scope: "notes" })).length).toBe(1);
      await db.run("UPDATE notes SET deleted_at = 100 WHERE id = ?", note!.id);
      await storage.rebuildFts();
      expect((await storage.search("Alpha", { scope: "notes" })).length).toBe(0);

      // Expired lease recovery unblocks crashed in_progress claims
      await db.run(
        `INSERT INTO cultivation_ops (op_id, item_revision_id, action, status, lease_owner, lease_expires_at, created_at, updated_at)
         VALUES ('op-crashed', ?, 'PENDING', 'in_progress', 'dead-worker', 10, 1, 1)`,
        firstRev.id
      );
      await expect(
        db.run(
          `INSERT INTO cultivation_ops (op_id, item_revision_id, action, status, lease_owner, lease_expires_at, created_at, updated_at)
           VALUES ('op-dup', ?, 'PENDING', 'in_progress', 'worker-2', 9999999999, 2, 2)`,
          firstRev.id
        )
      ).rejects.toThrow();

      const recovered = await storage.recoverExpiredLeases(100);
      expect(recovered).toBe(1);
      // Now a fresh claim succeeds
      await db.run(
        `INSERT INTO cultivation_ops (op_id, item_revision_id, action, status, lease_owner, lease_expires_at, created_at, updated_at)
         VALUES ('op-recovered', ?, 'PENDING', 'in_progress', 'worker-2', 9999999999, 100, 100)`,
        firstRev.id
      );
    } finally {
      await storage.close();
    }
  });
});

describe("MarkdownProjector crash recovery, proposals, symlinks & rollback", () => {
  it("handles human edits fail-closed, proposals discard/accept, predecessor crash recovery, and monotonic rollback", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const source = await storage.upsertSource({
        type: "url",
        canonicalKey: "https://example.com/fts5",
        visibility: "public",
        name: "FTS5",
        config: { url: "https://example.com/fts5" },
      });

      // Version 1 projected cleanly
      await storage.commitHarvestBatch(
        source.id,
        0,
        [{ externalId: "fts5", url: "https://example.com/fts5", title: "SQLite FTS5", text: "Version one text about triggers.", publishedAt: null }],
        null
      );
      const s1 = await projector.reconcilePending();
      expect(s1.applied).toBe(1);

      const notePath = path.join(ws.notesDir, "sqlite-fts5.md");
      expect(fs.existsSync(notePath)).toBe(true);
      expect(fs.readFileSync(notePath, "utf8")).toContain("Version one text");

      // Simulate human edit -> Version 2 must fail closed to .garden-proposals/
      fs.writeFileSync(notePath, "# My Custom Human Notes\nDo not clobber me!\n", "utf8");
      await storage.commitHarvestBatch(
        source.id,
        1,
        [{ externalId: "fts5", url: "https://example.com/fts5", title: "SQLite FTS5", text: "Version two updated text.", publishedAt: null }],
        null
      );
      const s2 = await projector.reconcilePending();
      expect(s2.proposalsWritten).toBe(1);
      expect(fs.readFileSync(notePath, "utf8")).toContain("Do not clobber me!");
      expect(fs.existsSync(path.join(ws.proposalsDir, "sqlite-fts5.md"))).toBe(true);

      // Discard preserves human edit and suppresses re-proposal on same version
      await projector.discardProposal("sqlite-fts5");
      expect((await storage.listProposals()).length).toBe(0);
      expect(fs.readFileSync(notePath, "utf8")).toContain("Do not clobber me!");

      // Version 3 triggers a fresh proposal; accept backs up human file and applies
      await storage.commitHarvestBatch(
        source.id,
        2,
        [{ externalId: "fts5", url: "https://example.com/fts5", title: "SQLite FTS5", text: "Version three text.", publishedAt: null }],
        null
      );
      const s3 = await projector.reconcilePending();
      expect(s3.proposalsWritten).toBe(1);
      const { backupPath } = await projector.acceptProposal("sqlite-fts5");
      expect(backupPath).not.toBeNull();
      expect(fs.readFileSync(backupPath!, "utf8")).toContain("Do not clobber me!");
      expect(fs.readFileSync(notePath, "utf8")).toContain("Version three text.");

      // Simulate interrupted predecessor crash (v4 written to disk before ack, then v5 enqueued)
      await storage.commitHarvestBatch(
        source.id,
        3,
        [{ externalId: "fts5", url: "https://example.com/fts5", title: "SQLite FTS5", text: "Version four crash test.", publishedAt: null }],
        null
      );
      const pendingV4 = await storage.getPendingOutbox();
      expect(pendingV4.length).toBe(1);
      const v4Body = await storage.getNoteRevisionBody(pendingV4[0]!.noteId, pendingV4[0]!.noteVersion);
      // Write v4 bytes directly to disk without marking outbox applied (simulating crash post-rename)
      fs.writeFileSync(notePath, v4Body!, "utf8");

      // Now enqueue v5 before reconciling v4
      await storage.commitHarvestBatch(
        source.id,
        4,
        [{ externalId: "fts5", url: "https://example.com/fts5", title: "SQLite FTS5", text: "Version five final text.", publishedAt: null }],
        null
      );
      const sReconcile = await projector.reconcilePending();
      expect(sReconcile.proposalsWritten).toBe(0); // Must NOT falsely flag v4 as a human edit!
      expect(fs.readFileSync(notePath, "utf8")).toContain("Version five final text.");

      // Monotonic rollback to version 1 creates version 6 restoring v1 content
      const rolled = await storage.rollbackNoteToVersion("sqlite-fts5", 1);
      expect(rolled.version).toBe(6);
      await projector.reconcilePending();
      expect(fs.readFileSync(notePath, "utf8")).toContain("Version one text");
      expect(sha256Text(fs.readFileSync(notePath, "utf8"))).toBe(sha256Text(rolled.bodyMd));
    } finally {
      await storage.close();
    }
  });

  it("rejects symlinks inside garden/ while allowing garden/ root itself to be a symlink", async () => {
    if (process.platform === "win32") return;
    const ws = makeWorkspace();
    const realTargetDir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-real-garden-"));
    tempDirs.push(realTargetDir);
    fs.symlinkSync(realTargetDir, ws.notesDir);

    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const source = await storage.upsertSource({
        type: "url",
        canonicalKey: "https://example.com/sym",
        visibility: "public",
        name: "Sym",
        config: { url: "https://example.com/sym" },
      });

      // Symlinked root dir works cleanly
      await storage.commitHarvestBatch(
        source.id,
        0,
        [{ externalId: "sym-ok", url: "https://example.com/sym", title: "Safe Note", text: "Works through root symlink.", publishedAt: null }],
        null
      );
      const okSummary = await projector.reconcilePending();
      expect(okSummary.applied).toBe(1);

      // Symlink inside garden/ is rejected
      const victim = path.join(ws.rootDir, "victim.txt");
      fs.writeFileSync(victim, "secret", "utf8");
      fs.symlinkSync(victim, path.join(realTargetDir, "bad-note.md"));

      await storage.commitHarvestBatch(
        source.id,
        1,
        [{ externalId: "sym-bad", url: "https://example.com/bad", title: "Bad Note", text: "Should fail.", publishedAt: null }],
        null
      );
      const badSummary = await projector.reconcilePending();
      expect(badSummary.failed).toBe(1);
      expect(fs.readFileSync(victim, "utf8")).toBe("secret");
    } finally {
      await storage.close();
    }
  });
});

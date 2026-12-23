import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../cli/logger.js";
import { assertValidSlug } from "../core/slug.js";
import type { OutboxRecord } from "../core/types.js";
import type { GardenStorage } from "./GardenStorage.js";
import { sha256Text } from "./noteRenderer.js";

export interface ProjectionSummary {
  applied: number;
  proposalsWritten: number;
  superseded: number;
  skippedDiscarded: number;
  failed: number;
}

/**
 * Serialized, crash-safe Markdown projector from `projection_outbox` into `./garden/`.
 * - Resolves `./garden/` root via `realpath` once (so symlinking `./garden/` into Obsidian works),
 *   then strictly rejects any symlink and verifies containment for every path below the garden root.
 * - Reconciles interrupted predecessors before superseding older pending outbox entries.
 * - Uses atomic `wx` temp-file creation + `fsync` + `rename` + directory `fsync`.
 * - Fails closed into `.garden-proposals/<slug>.md` whenever an external human edit is detected.
 */
export class MarkdownProjector {
  private readonly storage: GardenStorage;
  private readonly notesDir: string;
  private readonly proposalsDir: string;
  private readonly lockDir: string;
  private readonly logger?: Logger;

  constructor(options: {
    storage: GardenStorage;
    notesDir: string;
    proposalsDir: string;
    lockDir?: string;
    logger?: Logger;
  }) {
    this.storage = options.storage;
    this.notesDir = options.notesDir;
    this.proposalsDir = options.proposalsDir;
    this.lockDir = options.lockDir ?? path.join(path.dirname(options.notesDir), ".digital-gardener");
    this.logger = options.logger;
  }

  /**
   * Cross-process advisory lock preventing concurrent projectors or proposal commands
   * from racing between disk-hash checks and atomic renames.
   */
  private async withWorkspaceLock<T>(fn: () => Promise<T>): Promise<T> {
    fs.mkdirSync(this.lockDir, { recursive: true });
    const lockPath = path.join(this.lockDir, "projector.lock");
    const deadline = Date.now() + 10_000;
    const staleMs = 60_000;

    while (true) {
      try {
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
        } finally {
          fs.closeSync(fd);
        }
        break;
      } catch (err: any) {
        if (err?.code !== "EEXIST") throw err;
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > staleMs) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for projector lock at ${lockPath}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    try {
      return await fn();
    } finally {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore lock cleanup error
      }
    }
  }

  public async reconcilePending(options: { retryFailed?: boolean } = {}): Promise<ProjectionSummary> {
    return this.withWorkspaceLock(() => this.reconcilePendingLocked(options));
  }

  private async reconcilePendingLocked(options: { retryFailed?: boolean }): Promise<ProjectionSummary> {
    const summary: ProjectionSummary = {
      applied: 0,
      proposalsWritten: 0,
      superseded: 0,
      skippedDiscarded: 0,
      failed: 0,
    };

    const resolvedGardenRoot = this.ensureResolvedRoot(this.notesDir);
    const pending = await this.storage.getPendingOutbox({
      includeFailed: options.retryFailed ?? false,
    });
    if (pending.length === 0) return summary;

    // Group pending outbox items by noteId preserving ascending ID order
    const byNote = new Map<string, OutboxRecord[]>();
    for (const row of pending) {
      const list = byNote.get(row.noteId) ?? [];
      list.push(row);
      byNote.set(row.noteId, list);
    }

    for (const [noteId, rows] of byNote.entries()) {
      const latest = rows[rows.length - 1]!;
      let effectivePrevHash = latest.expectedPrevHash;
      let effectivePrevSlug = latest.previousSlug;
      let effectivePrevSlugHash = latest.previousExpectedHash;

      // Reconcile interrupted predecessors BEFORE superseding them and persist reconciled hashes transactionally
      for (let i = 0; i < rows.length - 1; i += 1) {
        const pred = rows[i]!;
        if (pred.op === "upsert" && pred.desiredHash) {
          const predPath = this.resolveNoteFilePath(resolvedGardenRoot, pred.targetSlug);
          const predDiskHash = this.readFileHashSafe(resolvedGardenRoot, predPath);
          if (predDiskHash === pred.desiredHash) {
            if (pred.previousSlug && pred.previousSlug !== pred.targetSlug) {
              await this.cleanupOldSlugIfOwned(
                resolvedGardenRoot,
                pred.previousSlug,
                noteId,
                pred.previousExpectedHash
              );
            }
            effectivePrevHash = pred.desiredHash;
            if (pred.targetSlug !== latest.targetSlug) {
              effectivePrevSlug = pred.targetSlug;
              effectivePrevSlugHash = pred.desiredHash;
            }
            await this.storage.reconcilePredecessorOutboxTx({
              predOutboxId: pred.id,
              successorOutboxId: latest.id,
              noteId,
              projectedHash: pred.desiredHash,
              projectedSlug: pred.targetSlug,
              successorPrevSlug: effectivePrevSlug,
              successorPrevSlugHash: effectivePrevSlugHash,
            });
            summary.applied += 1;
            continue;
          }
        }
        await this.storage.markOutboxStatus(pred.id, "superseded");
        summary.superseded += 1;
      }

      const reconciledLatest: OutboxRecord = {
        ...latest,
        expectedPrevHash: effectivePrevHash,
        previousSlug: effectivePrevSlug,
        previousExpectedHash: effectivePrevSlugHash,
      };

      try {
        const outcome = await this.applySingleOutbox(resolvedGardenRoot, reconciledLatest);
        if (outcome === "applied") summary.applied += 1;
        else if (outcome === "proposal_written") summary.proposalsWritten += 1;
        else if (outcome === "discarded") summary.skippedDiscarded += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.storage.markOutboxStatus(latest.id, "failed", message);
        this.logger?.error(`Projection failed for ${latest.targetSlug}: ${message}`);
        summary.failed += 1;
      }
    }

    return summary;
  }

  private async applySingleOutbox(
    resolvedGardenRoot: string,
    entry: OutboxRecord
  ): Promise<"applied" | "proposal_written" | "discarded"> {
    assertValidSlug(entry.targetSlug);
    const targetPath = this.resolveNoteFilePath(resolvedGardenRoot, entry.targetSlug);
    const currentDiskHash = this.readFileHashSafe(resolvedGardenRoot, targetPath);

    if (entry.op === "delete") {
      if (currentDiskHash === null) {
        await this.storage.markOutboxApplied({
          outboxId: entry.id,
          noteId: entry.noteId,
          projectedHash: null,
          projectedSlug: null,
        });
        return "applied";
      }

      const ownedByOther = await this.storage.isSlugOwnedByAnotherActiveNote(
        entry.targetSlug,
        entry.noteId
      );
      if (ownedByOther) {
        await this.storage.markOutboxApplied({
          outboxId: entry.id,
          noteId: entry.noteId,
          projectedHash: null,
          projectedSlug: null,
        });
        return "applied";
      }

      if (entry.expectedPrevHash && currentDiskHash === entry.expectedPrevHash) {
        this.assertNoSymlinkBelowRoot(resolvedGardenRoot, targetPath);
        fs.unlinkSync(targetPath);
        this.fsyncDirBestEffort(resolvedGardenRoot);
        await this.storage.markOutboxApplied({
          outboxId: entry.id,
          noteId: entry.noteId,
          projectedHash: null,
          projectedSlug: null,
        });
        return "applied";
      }

      throw new Error(
        `Refusing to delete human-modified file ${entry.targetSlug}.md (hash mismatch).`
      );
    }

    // op === 'upsert'
    const bodyMd = await this.storage.getNoteRevisionBody(entry.noteId, entry.noteVersion);
    if (bodyMd === null) {
      throw new Error(`Missing note revision (${entry.noteId} v${entry.noteVersion})`);
    }
    const desiredHash = entry.desiredHash ?? sha256Text(bodyMd);

    // Post-rename crash recovery: desired bytes already on disk -> finish cleanup & ack
    if (currentDiskHash === desiredHash) {
      if (entry.previousSlug && entry.previousSlug !== entry.targetSlug) {
        await this.cleanupOldSlugIfOwned(
          resolvedGardenRoot,
          entry.previousSlug,
          entry.noteId,
          entry.previousExpectedHash
        );
      }
      await this.storage.markOutboxApplied({
        outboxId: entry.id,
        noteId: entry.noteId,
        projectedHash: desiredHash,
        projectedSlug: entry.targetSlug,
      });
      return "applied";
    }

    // Check if target file is untouched (absent or matches expected previous projected hash)
    const canOverwrite =
      currentDiskHash === null ||
      (entry.expectedPrevHash !== null && currentDiskHash === entry.expectedPrevHash);

    if (!canOverwrite) {
      const note = await this.storage.getNoteByIdIncludingDeleted(entry.noteId);
      if (
        note &&
        note.acknowledgedDiskHash === currentDiskHash &&
        note.acknowledgedNoteVersion === entry.noteVersion
      ) {
        await this.storage.markOutboxStatus(entry.id, "discarded");
        return "discarded";
      }

      this.writeProposalFile(entry.targetSlug, bodyMd);
      await this.storage.markOutboxStatus(entry.id, "proposal_written");
      this.logger?.warn(
        `Human edit detected in garden/${entry.targetSlug}.md — wrote update to .garden-proposals/${entry.targetSlug}.md. Run "digital-gardener proposals accept ${entry.targetSlug}" or "discard".`
      );
      return "proposal_written";
    }

    // Revalidate on-disk hash right before atomic replacement (defends against concurrent external edits)
    const preWriteHash = this.readFileHashSafe(resolvedGardenRoot, targetPath);
    if (preWriteHash !== currentDiskHash) {
      this.writeProposalFile(entry.targetSlug, bodyMd);
      await this.storage.markOutboxStatus(entry.id, "proposal_written");
      return "proposal_written";
    }

    this.atomicWriteExclusive(resolvedGardenRoot, targetPath, bodyMd);

    if (entry.previousSlug && entry.previousSlug !== entry.targetSlug) {
      await this.cleanupOldSlugIfOwned(
        resolvedGardenRoot,
        entry.previousSlug,
        entry.noteId,
        entry.previousExpectedHash
      );
    }

    await this.storage.markOutboxApplied({
      outboxId: entry.id,
      noteId: entry.noteId,
      projectedHash: desiredHash,
      projectedSlug: entry.targetSlug,
    });
    return "applied";
  }

  public async acceptProposal(slug: string): Promise<{ backupPath: string | null }> {
    return this.withWorkspaceLock(async () => {
      assertValidSlug(slug);
      const proposals = await this.storage.listProposals();
      const proposal = proposals.find((p) => p.slug === slug);
      if (!proposal) {
        throw new Error(`No active pending proposal found for slug "${slug}"`);
      }

      const activeNote = await this.storage.getNoteBySlugOrId(slug);
      if (
        !activeNote ||
        activeNote.id !== proposal.noteId ||
        activeNote.version !== proposal.noteVersion
      ) {
        throw new Error(`Proposal for "${slug}" is obsolete (note changed or deleted).`);
      }

      const bodyMd = await this.storage.getNoteRevisionBody(proposal.noteId, proposal.noteVersion);
      if (bodyMd === null) {
        throw new Error(`Missing note revision for proposal "${slug}"`);
      }

      const resolvedGardenRoot = this.ensureResolvedRoot(this.notesDir);
      const targetPath = this.resolveNoteFilePath(resolvedGardenRoot, slug);
      const resolvedProposalsRoot = this.ensureResolvedRoot(this.proposalsDir);

      let backupPath: string | null = null;
      if (fs.existsSync(targetPath)) {
        this.assertNoSymlinkBelowRoot(resolvedGardenRoot, targetPath);
        const existingContent = fs.readFileSync(targetPath, "utf8");
        const backupName = `${slug}.backup.${Date.now()}.md`;
        backupPath = path.join(resolvedProposalsRoot, backupName);
        fs.writeFileSync(backupPath, existingContent, { encoding: "utf8", flag: "wx" });
      }

      this.atomicWriteExclusive(resolvedGardenRoot, targetPath, bodyMd);
      const desiredHash = proposal.desiredHash ?? sha256Text(bodyMd);

      const proposalFilePath = path.join(resolvedProposalsRoot, `${slug}.md`);
      if (fs.existsSync(proposalFilePath)) {
        fs.unlinkSync(proposalFilePath);
      }

      await this.storage.markOutboxApplied({
        outboxId: proposal.outboxId,
        noteId: proposal.noteId,
        projectedHash: desiredHash,
        projectedSlug: slug,
      });

      return { backupPath };
    });
  }

  public async discardProposal(slug: string): Promise<void> {
    return this.withWorkspaceLock(async () => {
      assertValidSlug(slug);
      const proposals = await this.storage.listProposals();
      const proposal = proposals.find((p) => p.slug === slug);
      if (!proposal) {
        throw new Error(`No active pending proposal found for slug "${slug}"`);
      }

      const activeNote = await this.storage.getNoteBySlugOrId(slug);
      if (
        !activeNote ||
        activeNote.id !== proposal.noteId ||
        activeNote.version !== proposal.noteVersion
      ) {
        throw new Error(`Proposal for "${slug}" is obsolete (note changed or deleted).`);
      }

      const resolvedGardenRoot = this.ensureResolvedRoot(this.notesDir);
      const targetPath = this.resolveNoteFilePath(resolvedGardenRoot, slug);
      const currentDiskHash = this.readFileHashSafe(resolvedGardenRoot, targetPath);
      if (!currentDiskHash) {
        throw new Error(`Cannot discard proposal: garden/${slug}.md does not exist on disk.`);
      }

      const resolvedProposalsRoot = this.ensureResolvedRoot(this.proposalsDir);
      const proposalFilePath = path.join(resolvedProposalsRoot, `${slug}.md`);
      if (fs.existsSync(proposalFilePath)) {
        fs.unlinkSync(proposalFilePath);
      }

      await this.storage.markProposalDiscarded({
        outboxId: proposal.outboxId,
        noteId: proposal.noteId,
        noteVersion: proposal.noteVersion,
        diskHash: currentDiskHash,
      });
    });
  }

  private async cleanupOldSlugIfOwned(
    resolvedGardenRoot: string,
    oldSlug: string,
    noteId: string,
    expectedOldHash: string | null
  ): Promise<void> {
    if (!expectedOldHash) return;
    assertValidSlug(oldSlug);
    const ownedByOther = await this.storage.isSlugOwnedByAnotherActiveNote(oldSlug, noteId);
    if (ownedByOther) return;
    const oldPath = this.resolveNoteFilePath(resolvedGardenRoot, oldSlug);
    const diskHash = this.readFileHashSafe(resolvedGardenRoot, oldPath);
    if (diskHash === expectedOldHash) {
      fs.unlinkSync(oldPath);
      this.fsyncDirBestEffort(resolvedGardenRoot);
    }
  }

  private ensureResolvedRoot(dirPath: string): string {
    fs.mkdirSync(dirPath, { recursive: true });
    return fs.realpathSync(dirPath);
  }

  private resolveNoteFilePath(resolvedGardenRoot: string, slug: string): string {
    assertValidSlug(slug);
    const candidate = path.resolve(resolvedGardenRoot, `${slug}.md`);
    if (path.dirname(candidate) !== resolvedGardenRoot) {
      throw new Error(`Path escapes garden root: ${candidate}`);
    }
    return candidate;
  }

  private assertNoSymlinkBelowRoot(resolvedGardenRoot: string, targetPath: string): void {
    const relative = path.relative(resolvedGardenRoot, targetPath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Path escapes garden root: ${targetPath}`);
    }
    const parts = relative.split(path.sep);
    let cursor = resolvedGardenRoot;
    for (const part of parts) {
      cursor = path.join(cursor, part);
      if (fs.existsSync(cursor)) {
        const stat = fs.lstatSync(cursor);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to operate on symlink inside garden: ${cursor}`);
        }
      }
    }
  }

  private readFileHashSafe(resolvedGardenRoot: string, filePath: string): string | null {
    if (!fs.existsSync(filePath)) return null;
    this.assertNoSymlinkBelowRoot(resolvedGardenRoot, filePath);
    const content = fs.readFileSync(filePath, "utf8");
    return sha256Text(content);
  }

  private atomicWriteExclusive(
    resolvedGardenRoot: string,
    targetPath: string,
    content: string
  ): void {
    this.assertNoSymlinkBelowRoot(resolvedGardenRoot, targetPath);
    const tmpPath = path.join(
      resolvedGardenRoot,
      `.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}.md`
    );

    const fd = fs.openSync(tmpPath, "wx", 0o644);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } catch (err) {
      fs.closeSync(fd);
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    fs.closeSync(fd);
    fs.renameSync(tmpPath, targetPath);
    this.fsyncDirBestEffort(resolvedGardenRoot);
  }

  private writeProposalFile(slug: string, content: string): void {
    const resolvedProposalsRoot = this.ensureResolvedRoot(this.proposalsDir);
    const proposalPath = path.join(resolvedProposalsRoot, `${slug}.md`);
    this.atomicWriteExclusive(resolvedProposalsRoot, proposalPath, content);
  }

  private fsyncDirBestEffort(dirPath: string): void {
    try {
      const dirFd = fs.openSync(dirPath, "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Some platforms/filesystems do not support fsync on directory descriptors
    }
  }
}

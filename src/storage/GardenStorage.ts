import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { open, type Database } from "sqlite";
import sqlite3 from "sqlite3";
import {
  sanitizeHarvestedText,
  sanitizeHttpUrl,
  sanitizeMetadata,
  sanitizeSingleLineText,
} from "../core/sanitizer.js";
import { allocateUniqueSlug, assertValidSlug } from "../core/slug.js";
import type {
  GardenStatus,
  HarvestedItem,
  NoteCitationRecord,
  NoteClaim,
  NoteKind,
  NoteRecord,
  OutboxRecord,
  SearchHit,
  SourceRecord,
  SourceType,
  Visibility,
} from "../core/types.js";
import { buildSafeFtsQuery, clampSearchLimit } from "./ftsQuery.js";
import { ALL_MIGRATIONS } from "./migrations/index.js";
import { renderNoteMarkdown, sha256Text } from "./noteRenderer.js";

export interface CommitHarvestResult {
  newItems: number;
  newRevisions: number;
  unchangedItems: number;
  deletedClippings: number;
  clippingNoteIds: string[];
}

export interface ProposalRecord {
  outboxId: number;
  noteId: string;
  noteVersion: number;
  slug: string;
  desiredHash: string | null;
  updatedAt: number;
}

export class GardenStorage {
  private db: Database<sqlite3.Database, sqlite3.Statement> | null = null;
  private readonly dbPath: string;
  private readonly readOnly: boolean;

  constructor(dbPath: string, options: { readOnly?: boolean } = {}) {
    this.dbPath = dbPath;
    this.readOnly = options.readOnly ?? false;
  }

  public async open(): Promise<void> {
    if (this.db) return;

    if (!this.readOnly && this.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    const mode = this.readOnly
      ? sqlite3.OPEN_READONLY
      : sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE;

    this.db = await open({
      filename: this.dbPath,
      driver: sqlite3.Database,
      mode,
    });

    await this.db.exec("PRAGMA trusted_schema = OFF;");
    await this.db.exec("PRAGMA foreign_keys = ON;");
    await this.db.exec("PRAGMA busy_timeout = 5000;");

    if (this.readOnly) {
      // Validate B-tree integrity on core tables without invoking FTS5's write-requiring xIntegrity path on OPEN_READONLY.
      for (const table of ["schema_migrations", "sources", "items", "item_revisions", "notes", "note_revisions"]) {
        const rows = await this.db.all<Array<{ quick_check: string }>>(`PRAGMA quick_check(${table});`);
        const failed = rows.find((r) => r.quick_check !== "ok");
        if (rows.length === 0 || failed) {
          await this.close();
          throw new Error(
            `SQLite quick_check(${table}) failed for ${this.dbPath}: ${failed?.quick_check ?? "no result"}`
          );
        }
      }
      return;
    }

    await this.db.exec("PRAGMA recursive_triggers = ON;");
    await this.db.exec("PRAGMA journal_mode = WAL;");
    await this.db.exec("PRAGMA secure_delete = ON;");

    await this.runMigrations();
  }

  public async close(): Promise<void> {
    if (!this.db) return;
    await this.db.close();
    this.db = null;
  }

  private requireDb(): Database<sqlite3.Database, sqlite3.Statement> {
    if (!this.db) {
      throw new Error("GardenStorage is not open. Call open() first.");
    }
    return this.db;
  }

  private requireWritable(): Database<sqlite3.Database, sqlite3.Statement> {
    if (this.readOnly) {
      throw new Error("GardenStorage is open in read-only mode.");
    }
    return this.requireDb();
  }

  private async runMigrations(): Promise<void> {
    const db = this.requireWritable();
    // Rebuilding sources with existing items requires disabling FK enforcement
    // on this connection only. Validate the result before committing the swap.
    await db.exec("PRAGMA foreign_keys = OFF;");
    await db.exec("BEGIN IMMEDIATE;");
    try {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY NOT NULL,
          applied_at INTEGER NOT NULL
        );
      `);

      const appliedRows = await db.all<Array<{ version: number }>>(
        "SELECT version FROM schema_migrations ORDER BY version ASC"
      );
      const applied = new Set(appliedRows.map((r) => r.version));

      for (const migration of ALL_MIGRATIONS) {
        if (applied.has(migration.version)) continue;
        const now = Math.floor(Date.now() / 1000);
        await db.exec(migration.sql);
        if (await db.get("PRAGMA foreign_key_check")) {
          throw new Error(`Foreign key violation in migration ${migration.version}`);
        }
        await db.run(
          "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
          migration.version,
          now
        );
      }

      await db.exec("COMMIT;");
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    } finally {
      await db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  public async upsertSource(input: {
    type: SourceType;
    canonicalKey: string;
    visibility: Visibility;
    name: string;
    config: Record<string, unknown>;
  }): Promise<SourceRecord> {
    const db = this.requireWritable();
    const now = Math.floor(Date.now() / 1000);
    const safeName = sanitizeSingleLineText(input.name) || input.canonicalKey;
    const configJson = JSON.stringify(sanitizeMetadata(input.config));

    const existing = await db.get<any>(
      "SELECT * FROM sources WHERE canonical_key = ?",
      input.canonicalKey
    );

    if (existing) {
      await db.run(
        `UPDATE sources
         SET name = ?, config_json = ?, visibility = ?, archived_at = NULL
         WHERE id = ?`,
        safeName,
        configJson,
        input.visibility === "private" || existing.visibility === "private" ? "private" : "public",
        existing.id
      );
      const updated = await db.get<any>("SELECT * FROM sources WHERE id = ?", existing.id);
      return this.mapSourceRow(updated);
    }

    const id = crypto.randomUUID();
    await db.run(
      `INSERT INTO sources (id, type, canonical_key, visibility, name, config_json, cursor, cursor_generation, last_fetched_at, archived_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, ?)`,
      id,
      input.type,
      input.canonicalKey,
      input.visibility,
      safeName,
      configJson,
      now
    );

    const created = await db.get<any>("SELECT * FROM sources WHERE id = ?", id);
    return this.mapSourceRow(created);
  }

  public async listSources(options: { includeArchived?: boolean } = {}): Promise<SourceRecord[]> {
    const db = this.requireDb();
    const rows = options.includeArchived
      ? await db.all<any[]>("SELECT * FROM sources ORDER BY created_at ASC")
      : await db.all<any[]>("SELECT * FROM sources WHERE archived_at IS NULL ORDER BY created_at ASC");
    return rows.map((row) => this.mapSourceRow(row));
  }

  public async getSourceById(id: string): Promise<SourceRecord | null> {
    const db = this.requireDb();
    const row = await db.get<any>("SELECT * FROM sources WHERE id = ?", id);
    return row ? this.mapSourceRow(row) : null;
  }

  /**
   * Atomically commits harvested items, append-only item_revisions (handling A -> B -> A reversions),
   * deterministic zero-key clipping notes + projection_outbox entries, and the updated source cursor.
   * Rejects overlapping out-of-order commits via `expectedCursorGeneration`.
   */
  public async commitHarvestBatch(
    sourceId: string,
    expectedCursorGeneration: number,
    harvestedItems: HarvestedItem[],
    nextCursor: string | null,
    options: { visibility?: Visibility; deletedExternalIds?: string[] } = {}
  ): Promise<CommitHarvestResult> {
    const db = this.requireWritable();
    const now = Math.floor(Date.now() / 1000);

    let newItems = 0;
    let newRevisions = 0;
    let unchangedItems = 0;
    let deletedClippings = 0;
    const clippingNoteIds: string[] = [];

    await db.exec("BEGIN IMMEDIATE;");
    try {
      const sourceRow = await db.get<any>(
        "SELECT * FROM sources WHERE id = ? AND archived_at IS NULL",
        sourceId
      );
      if (!sourceRow) {
        throw new Error(`Active source not found: ${sourceId}`);
      }
      if (sourceRow.cursor_generation !== expectedCursorGeneration) {
        throw new Error(
          `Concurrent harvest conflict on source ${sourceId}: expected generation ${expectedCursorGeneration}, got ${sourceRow.cursor_generation}`
        );
      }

      const sourceVisibility: Visibility =
        sourceRow.visibility === "private" || options.visibility === "private"
          ? "private"
          : "public";

      // If a previously public source turned private, promote the source AND all notes citing it transactionally.
      if (sourceVisibility === "private" && sourceRow.visibility !== "private") {
        await db.run("UPDATE sources SET visibility = 'private' WHERE id = ?", sourceId);
        await db.run(
          `UPDATE notes
           SET visibility = 'private', updated_at = ?
           WHERE visibility != 'private'
             AND (
               source_item_id IN (SELECT id FROM items WHERE source_id = ?)
               OR id IN (
                 SELECT DISTINCT nc.note_id
                 FROM note_citations nc
                 JOIN item_revisions ir ON ir.id = nc.item_revision_id
                 JOIN items i ON i.id = ir.item_id
                 WHERE i.source_id = ?
               )
             )`,
          now,
          sourceId,
          sourceId
        );
      }

      for (const rawItem of harvestedItems) {
        const sanitizedText = sanitizeHarvestedText(rawItem.text);
        if (!sanitizedText) continue;

        const safeTitle = sanitizeSingleLineText(rawItem.title) || "Untitled";
        const safeUrl = sanitizeHttpUrl(rawItem.url);
        const safeMeta = JSON.stringify(sanitizeMetadata(rawItem.metadata));
        const contentHash = sha256Text(
          `${safeTitle}\n${sanitizedText.replace(/\s+/g, " ").trim()}`
        );

        let itemRow = await db.get<any>(
          "SELECT * FROM items WHERE source_id = ? AND external_id = ?",
          sourceId,
          rawItem.externalId
        );

        let itemId: string;
        let nextSeq = 1;

        if (!itemRow) {
          itemId = crypto.randomUUID();
          await db.run(
            `INSERT INTO items (id, source_id, external_id, url, latest_title, current_revision_id, published_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
            itemId,
            sourceId,
            rawItem.externalId,
            safeUrl,
            safeTitle,
            rawItem.publishedAt ?? null,
            now,
            now
          );
          newItems += 1;
        } else {
          itemId = itemRow.id;
          if (itemRow.current_revision_id) {
            const currentRev = await db.get<{ content_hash: string; revision_seq: number }>(
              "SELECT content_hash, revision_seq FROM item_revisions WHERE id = ?",
              itemRow.current_revision_id
            );
            if (currentRev && currentRev.content_hash === contentHash) {
              unchangedItems += 1;
              continue;
            }
            nextSeq = (currentRev?.revision_seq ?? 0) + 1;
          } else {
            const maxRow = await db.get<{ max_seq: number | null }>(
              "SELECT MAX(revision_seq) AS max_seq FROM item_revisions WHERE item_id = ?",
              itemId
            );
            nextSeq = (maxRow?.max_seq ?? 0) + 1;
          }
        }

        const revisionId = crypto.randomUUID();
        await db.run(
          `INSERT INTO item_revisions (id, item_id, revision_seq, content_hash, title, sanitized_text, metadata_json, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          revisionId,
          itemId,
          nextSeq,
          contentHash,
          safeTitle,
          sanitizedText,
          safeMeta,
          now
        );

        await db.run(
          `UPDATE items
           SET latest_title = ?, url = COALESCE(?, url), current_revision_id = ?, published_at = COALESCE(?, published_at), updated_at = ?
           WHERE id = ?`,
          safeTitle,
          safeUrl,
          revisionId,
          rawItem.publishedAt ?? null,
          now,
          itemId
        );

        newRevisions += 1;

        // Deterministic zero-key clipping projection for both `add` and `update`
        const rawMetaTags = Array.isArray(rawItem.metadata?.tags)
          ? rawItem.metadata.tags.filter((t): t is string => typeof t === "string")
          : [];
        const clippingNoteId = await this.upsertClippingNoteTx(db, {
          itemId,
          itemRevisionId: revisionId,
          title: safeTitle,
          sanitizedText,
          sourceUrl: safeUrl,
          extraTags: rawMetaTags,
          visibility: sourceVisibility,
          now,
        });
        clippingNoteIds.push(clippingNoteId);
      }

      // Soft-delete clippings for removed local files (append-only item_revisions stay intact for evergreen citations)
      if (options.deletedExternalIds && options.deletedExternalIds.length > 0) {
        for (const extId of options.deletedExternalIds) {
          const itemRow = await db.get<{ id: string }>(
            "SELECT id FROM items WHERE source_id = ? AND external_id = ?",
            sourceId,
            extId
          );
          if (!itemRow) continue;
          const activeClippings = await db.all<any[]>(
            `SELECT * FROM notes
             WHERE source_item_id = ? AND kind = 'clipping' AND deleted_at IS NULL`,
            itemRow.id
          );
          for (const clip of activeClippings) {
            await db.run(
              "UPDATE notes SET deleted_at = ?, updated_at = ? WHERE id = ?",
              now,
              now,
              clip.id
            );
            await db.run(
              `UPDATE projection_outbox
               SET status = 'superseded', updated_at = ?
               WHERE note_id = ? AND status IN ('pending', 'proposal_written')`,
              now,
              clip.id
            );
            await db.run(
              `INSERT INTO projection_outbox (
                 note_id, note_version, op, target_slug, previous_slug,
                 expected_prev_hash, previous_expected_hash, desired_hash,
                 status, error_text, created_at, updated_at
               ) VALUES (?, ?, 'delete', ?, NULL, ?, NULL, NULL, 'pending', NULL, ?, ?)`,
              clip.id,
              clip.version,
              clip.last_projected_slug ?? clip.slug,
              clip.last_projected_hash ?? null,
              now,
              now
            );
            deletedClippings += 1;
          }
        }
      }

      const cursorRes = await db.run(
        `UPDATE sources
         SET cursor = ?, cursor_generation = cursor_generation + 1, last_fetched_at = ?
         WHERE id = ? AND cursor_generation = ?`,
        nextCursor,
        now,
        sourceId,
        expectedCursorGeneration
      );

      if ((cursorRes.changes ?? 0) !== 1) {
        throw new Error(`Failed to advance cursor generation for source ${sourceId}`);
      }

      await db.exec("COMMIT;");
      return { newItems, newRevisions, unchangedItems, deletedClippings, clippingNoteIds };
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  private async upsertClippingNoteTx(
    db: Database<sqlite3.Database, sqlite3.Statement>,
    params: {
      itemId: string;
      itemRevisionId: string;
      title: string;
      sanitizedText: string;
      sourceUrl: string | null;
      extraTags?: string[];
      visibility: Visibility;
      now: number;
    }
  ): Promise<string> {
    const existingClipping = await db.get<any>(
      `SELECT * FROM notes
       WHERE source_item_id = ? AND kind = 'clipping' AND deleted_at IS NULL`,
      params.itemId
    );

    const excerptSlice = this.buildClippingExcerpt(params.sanitizedText);
    const claimId = "clipping-excerpt";
    const claimText = excerptSlice.summary;
    const tags = Array.from(
      new Set([
        "clipping",
        ...(params.extraTags ?? [])
          .map((t) => sanitizeSingleLineText(t).toLowerCase())
          .filter(Boolean),
      ])
    ).slice(0, 20);
    const tagsText = tags.join(" ");

    let noteId: string;
    let slug: string;
    let nextVersion: number;
    let expectedPrevHash: string | null;
    let previousSlug: string | null;
    let previousExpectedHash: string | null;

    if (existingClipping) {
      noteId = existingClipping.id;
      slug = existingClipping.slug; // Stable once assigned
      nextVersion = existingClipping.version + 1;
      expectedPrevHash = existingClipping.last_projected_hash ?? null;
      previousSlug =
        existingClipping.last_projected_slug && existingClipping.last_projected_slug !== slug
          ? existingClipping.last_projected_slug
          : null;
      previousExpectedHash = previousSlug ? existingClipping.last_projected_hash ?? null : null;
    } else {
      noteId = crypto.randomUUID();
      slug = await allocateUniqueSlug(params.title, async (candidate) => {
        const found = await db.get<{ id: string }>(
          "SELECT id FROM notes WHERE slug = ? AND deleted_at IS NULL",
          candidate
        );
        return Boolean(found);
      });
      nextVersion = 1;
      expectedPrevHash = null;
      previousSlug = null;
      previousExpectedHash = null;
    }

    assertValidSlug(slug);

    const { markdown, sha256 } = renderNoteMarkdown({
      id: noteId,
      slug,
      title: params.title,
      kind: "clipping",
      version: nextVersion,
      updatedAt: params.now,
      tags,
      claims: [
        {
          text: claimText,
          citations: [
            {
              quoteExcerpt: excerptSlice.quote,
              sourceUrl: params.sourceUrl,
            },
          ],
        },
      ],
    });

    const claimsJson = JSON.stringify([{ claimId, text: claimText } satisfies NoteClaim]);

    if (existingClipping) {
      await db.run(
        `UPDATE notes
         SET title = ?, tags_text = ?, body_md = ?, version = ?, visibility = ?, updated_at = ?
         WHERE id = ?`,
        params.title,
        tagsText,
        markdown,
        nextVersion,
        params.visibility === "private" || existingClipping.visibility === "private"
          ? "private"
          : "public",
        params.now,
        noteId
      );
    } else {
      await db.run(
        `INSERT INTO notes (
           id, kind, visibility, source_item_id, slug, title, tags_text, body_md,
           version, last_projected_hash, last_projected_slug,
           acknowledged_disk_hash, acknowledged_note_version, deleted_at, created_at, updated_at
         ) VALUES (?, 'clipping', ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        noteId,
        params.visibility,
        params.itemId,
        slug,
        params.title,
        tagsText,
        markdown,
        params.now,
        params.now
      );
    }

    await db.run(
      `INSERT INTO note_revisions (id, note_id, version, kind, slug, title, tags_text, body_md, claims_json, op_id, created_at)
       VALUES (?, ?, ?, 'clipping', ?, ?, ?, ?, ?, NULL, ?)`,
      crypto.randomUUID(),
      noteId,
      nextVersion,
      slug,
      params.title,
      tagsText,
      markdown,
      claimsJson,
      params.now
    );

    await db.run(
      `INSERT INTO note_citations (note_id, note_version, claim_id, item_revision_id, source_url, quote_excerpt, span_start, span_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      noteId,
      nextVersion,
      claimId,
      params.itemRevisionId,
      params.sourceUrl,
      excerptSlice.quote,
      excerptSlice.spanStart,
      excerptSlice.spanEnd
    );

    // Supersede any older pending proposals for this note so resolving a newer version never resurrects an older proposal
    await db.run(
      `UPDATE projection_outbox
       SET status = 'superseded', updated_at = ?
       WHERE note_id = ? AND status = 'proposal_written'`,
      params.now,
      noteId
    );

    await db.run(
      `INSERT INTO projection_outbox (
         note_id, note_version, op, target_slug, previous_slug,
         expected_prev_hash, previous_expected_hash, desired_hash,
         status, error_text, created_at, updated_at
       ) VALUES (?, ?, 'upsert', ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      noteId,
      nextVersion,
      slug,
      previousSlug,
      expectedPrevHash,
      previousExpectedHash,
      sha256,
      params.now,
      params.now
    );

    return noteId;
  }

  private buildClippingExcerpt(sanitizedText: string): {
    summary: string;
    quote: string;
    spanStart: number;
    spanEnd: number;
  } {
    const startIdx = sanitizedText.search(/\S/);
    const spanStart = startIdx >= 0 ? startIdx : 0;
    const maxLen = 280;
    let rawSlice = sanitizedText.slice(spanStart, spanStart + maxLen);
    // Prefer trimming on a word boundary when slicing inside a longer document
    if (spanStart + maxLen < sanitizedText.length && !/\s/.test(sanitizedText[spanStart + maxLen] ?? "")) {
      const lastSpace = rawSlice.lastIndexOf(" ");
      if (lastSpace > 80) {
        rawSlice = rawSlice.slice(0, lastSpace);
      }
    }
    const trimmed = rawSlice.trimEnd();
    const spanEnd = Math.max(spanStart + 1, spanStart + trimmed.length);
    const quote = sanitizedText.slice(spanStart, spanEnd);
    const singleLine = sanitizeSingleLineText(quote);
    let summary = singleLine;
    if (singleLine.length > 200) {
      const cut = singleLine.slice(0, 197);
      const lastSpace = cut.lastIndexOf(" ");
      summary = `${(lastSpace > 80 ? cut.slice(0, lastSpace) : cut).trimEnd()}...`;
    }
    return {
      summary: summary || "Harvested source clipping.",
      quote,
      spanStart,
      spanEnd,
    };
  }

  public async search(
    query: string,
    options: { scope?: "notes" | "items" | "all"; limit?: number } = {}
  ): Promise<SearchHit[]> {
    const db = this.requireDb();
    const ftsQuery = buildSafeFtsQuery(query);
    if (!ftsQuery) return [];

    const scope = options.scope ?? "notes";
    const limit = clampSearchLimit(options.limit, 10);
    const hits: SearchHit[] = [];

    if (scope === "notes" || scope === "all") {
      const noteRows = await db.all<any[]>(
        `SELECT n.id, n.slug, n.kind, n.title, n.updated_at,
                snippet(notes_fts, 1, '', '', '...', 24) AS snippet,
                bm25(notes_fts) AS rank
         FROM notes_fts
         JOIN notes n ON n.rowid = notes_fts.rowid
         WHERE notes_fts MATCH ? AND n.deleted_at IS NULL
         ORDER BY rank ASC
         LIMIT ?`,
        ftsQuery,
        limit
      );

      for (const row of noteRows) {
        hits.push({
          type: "note",
          id: row.id,
          slug: row.slug,
          kind: row.kind,
          title: row.title,
          snippet: sanitizeSingleLineText(row.snippet ?? ""),
          updatedAt: row.updated_at,
          rank: row.rank,
        });
      }
    }

    if (scope === "items" || scope === "all") {
      const itemRows = await db.all<any[]>(
        `SELECT ir.id, ir.title, i.url, ir.fetched_at,
                snippet(items_fts, 1, '', '', '...', 24) AS snippet,
                bm25(items_fts) AS rank
         FROM items_fts
         JOIN item_revisions ir ON ir.rowid = items_fts.rowid
         JOIN items i ON i.id = ir.item_id
         WHERE items_fts MATCH ? AND i.current_revision_id = ir.id
         ORDER BY rank ASC
         LIMIT ?`,
        ftsQuery,
        limit
      );

      for (const row of itemRows) {
        hits.push({
          type: "item",
          id: row.id,
          title: row.title,
          snippet: sanitizeSingleLineText(row.snippet ?? ""),
          sourceUrl: row.url ?? null,
          updatedAt: row.fetched_at,
          rank: row.rank,
        });
      }
    }

    hits.sort((a, b) => a.rank - b.rank);
    return hits.slice(0, limit);
  }

  public async getNoteBySlugOrId(slugOrId: string): Promise<NoteRecord | null> {
    const db = this.requireDb();
    const row = await db.get<any>(
      `SELECT * FROM notes
       WHERE deleted_at IS NULL AND (slug = ? OR id = ?)
       LIMIT 1`,
      slugOrId,
      slugOrId
    );
    return row ? this.mapNoteRow(row) : null;
  }

  public async getNoteByIdIncludingDeleted(noteId: string): Promise<NoteRecord | null> {
    const db = this.requireDb();
    const row = await db.get<any>("SELECT * FROM notes WHERE id = ? LIMIT 1", noteId);
    return row ? this.mapNoteRow(row) : null;
  }

  public async getNoteRevisionBody(noteId: string, version: number): Promise<string | null> {
    const db = this.requireDb();
    const row = await db.get<{ body_md: string }>(
      "SELECT body_md FROM note_revisions WHERE note_id = ? AND version = ?",
      noteId,
      version
    );
    return row?.body_md ?? null;
  }

  public async getNoteCitations(noteId: string, version: number): Promise<NoteCitationRecord[]> {
    const db = this.requireDb();
    const rows = await db.all<any[]>(
      `SELECT claim_id, item_revision_id, source_url, quote_excerpt, span_start, span_end
       FROM note_citations
       WHERE note_id = ? AND note_version = ?
       ORDER BY id ASC`,
      noteId,
      version
    );
    return rows.map((r) => ({
      claimId: r.claim_id,
      itemRevisionId: r.item_revision_id,
      sourceUrl: r.source_url ?? null,
      quoteExcerpt: r.quote_excerpt,
      spanStart: r.span_start,
      spanEnd: r.span_end,
    }));
  }

  public async listNotes(options: { tag?: string; visibility?: Visibility; limit?: number } = {}): Promise<NoteRecord[]> {
    const db = this.requireDb();
    const limit = clampSearchLimit(options.limit, 50);
    const clauses = ["deleted_at IS NULL"];
    const params: unknown[] = [];

    if (options.visibility) {
      clauses.push("visibility = ?");
      params.push(options.visibility);
    }
    if (options.tag) {
      clauses.push("(' ' || tags_text || ' ') LIKE ?");
      params.push(`% ${options.tag.toLowerCase().trim()} %`);
    }

    params.push(limit);
    const rows = await db.all<any[]>(
      `SELECT * FROM notes WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, slug ASC LIMIT ?`,
      ...params
    );
    return rows.map((r) => this.mapNoteRow(r));
  }

  /**
   * Unbounded consistent snapshot export for `StaticPublisher` (never clamped to interactive search limits).
   */
  public async exportAllNotesSnapshot(options: { visibility: Visibility }): Promise<{
    notes: NoteRecord[];
    excludedPrivateCount: number;
  }> {
    const db = this.requireDb();
    await db.exec("BEGIN DEFERRED;");
    try {
      const rows = await db.all<any[]>(
        `SELECT * FROM notes
         WHERE deleted_at IS NULL AND visibility = ?
         ORDER BY updated_at DESC, slug ASC`,
        options.visibility
      );
      const privRow = await db.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM notes WHERE deleted_at IS NULL AND visibility = 'private'"
      );
      await db.exec("COMMIT;");
      return {
        notes: rows.map((r) => this.mapNoteRow(r)),
        excludedPrivateCount: privRow?.c ?? 0,
      };
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  public async getPendingOutbox(options: { includeFailed?: boolean } = {}): Promise<OutboxRecord[]> {
    const db = this.requireDb();
    const sql = options.includeFailed
      ? "SELECT * FROM projection_outbox WHERE status IN ('pending', 'failed') ORDER BY id ASC"
      : "SELECT * FROM projection_outbox WHERE status = 'pending' ORDER BY id ASC";
    const rows = await db.all<any[]>(sql);
    return rows.map((r) => this.mapOutboxRow(r));
  }

  /**
   * Atomically acknowledges an interrupted predecessor outbox entry AND persists the updated
   * effective predecessor hash/slug onto its successor so a second crash never causes false conflicts.
   */
  public async reconcilePredecessorOutboxTx(params: {
    predOutboxId: number;
    successorOutboxId: number;
    noteId: string;
    projectedHash: string;
    projectedSlug: string;
    successorPrevSlug: string | null;
    successorPrevSlugHash: string | null;
  }): Promise<void> {
    const db = this.requireWritable();
    const now = Math.floor(Date.now() / 1000);
    await db.exec("BEGIN IMMEDIATE;");
    try {
      await db.run(
        "UPDATE projection_outbox SET status = 'applied', error_text = NULL, updated_at = ? WHERE id = ? AND status IN ('pending', 'failed')",
        now,
        params.predOutboxId
      );
      await db.run(
        `UPDATE notes
         SET last_projected_hash = ?, last_projected_slug = ?,
             acknowledged_disk_hash = NULL, acknowledged_note_version = NULL
         WHERE id = ?`,
        params.projectedHash,
        params.projectedSlug,
        params.noteId
      );
      await db.run(
        `UPDATE projection_outbox
         SET expected_prev_hash = ?, previous_slug = ?, previous_expected_hash = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending', 'failed')`,
        params.projectedHash,
        params.successorPrevSlug,
        params.successorPrevSlugHash,
        now,
        params.successorOutboxId
      );
      await db.exec("COMMIT;");
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  public async getPendingOutboxForNote(noteId: string): Promise<OutboxRecord[]> {
    const db = this.requireDb();
    const rows = await db.all<any[]>(
      "SELECT * FROM projection_outbox WHERE note_id = ? AND status = 'pending' ORDER BY id ASC",
      noteId
    );
    return rows.map((r) => this.mapOutboxRow(r));
  }

  public async isSlugOwnedByAnotherActiveNote(slug: string, excludeNoteId: string): Promise<boolean> {
    const db = this.requireDb();
    const row = await db.get<{ id: string }>(
      "SELECT id FROM notes WHERE slug = ? AND deleted_at IS NULL AND id != ? LIMIT 1",
      slug,
      excludeNoteId
    );
    return Boolean(row);
  }

  public async markOutboxApplied(params: {
    outboxId: number;
    noteId: string;
    projectedHash: string | null;
    projectedSlug: string | null;
  }): Promise<boolean> {
    const db = this.requireWritable();
    const now = Math.floor(Date.now() / 1000);
    await db.exec("BEGIN IMMEDIATE;");
    try {
      const res = await db.run(
        "UPDATE projection_outbox SET status = 'applied', error_text = NULL, updated_at = ? WHERE id = ? AND status IN ('pending', 'proposal_written', 'failed')",
        now,
        params.outboxId
      );
      if ((res.changes ?? 0) !== 1) {
        await db.exec("ROLLBACK;");
        return false;
      }
      // Supersede any older proposal_written rows for this note so resolving never resurrects stale proposals
      await db.run(
        "UPDATE projection_outbox SET status = 'superseded', updated_at = ? WHERE note_id = ? AND id < ? AND status = 'proposal_written'",
        now,
        params.noteId,
        params.outboxId
      );
      await db.run(
        `UPDATE notes
         SET last_projected_hash = ?, last_projected_slug = ?,
             acknowledged_disk_hash = NULL, acknowledged_note_version = NULL
         WHERE id = ?`,
        params.projectedHash,
        params.projectedSlug,
        params.noteId
      );
      await db.exec("COMMIT;");
      return true;
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  public async markOutboxStatus(
    outboxId: number,
    status: OutboxRecord["status"],
    errorText: string | null = null
  ): Promise<void> {
    const db = this.requireWritable();
    const now = Math.floor(Date.now() / 1000);
    await db.exec("BEGIN IMMEDIATE;");
    try {
      const row = await db.get<{ note_id: string }>(
        "SELECT note_id FROM projection_outbox WHERE id = ?",
        outboxId
      );
      if (status === "proposal_written" && row) {
        await db.run(
          "UPDATE projection_outbox SET status = 'superseded', updated_at = ? WHERE note_id = ? AND id < ? AND status = 'proposal_written'",
          now,
          row.note_id,
          outboxId
        );
      }
      await db.run(
        "UPDATE projection_outbox SET status = ?, error_text = ?, updated_at = ? WHERE id = ?",
        status,
        errorText,
        now,
        outboxId
      );
      await db.exec("COMMIT;");
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  public async listProposals(): Promise<ProposalRecord[]> {
    const db = this.requireDb();
    // Only return proposals matching the CURRENT active note ID, version, and slug
    const rows = await db.all<any[]>(
      `SELECT o.id AS outbox_id, o.note_id, o.note_version, o.target_slug, o.desired_hash, o.updated_at
       FROM projection_outbox o
       JOIN notes n ON n.id = o.note_id
       WHERE o.status = 'proposal_written'
         AND n.deleted_at IS NULL
         AND n.version = o.note_version
         AND n.slug = o.target_slug
       ORDER BY o.id DESC`
    );
    const seen = new Set<string>();
    const results: ProposalRecord[] = [];
    for (const row of rows) {
      if (seen.has(row.target_slug)) continue;
      seen.add(row.target_slug);
      results.push({
        outboxId: row.outbox_id,
        noteId: row.note_id,
        noteVersion: row.note_version,
        slug: row.target_slug,
        desiredHash: row.desired_hash ?? null,
        updatedAt: row.updated_at,
      });
    }
    return results;
  }

  public async markProposalDiscarded(params: {
    outboxId: number;
    noteId: string;
    noteVersion: number;
    diskHash: string;
  }): Promise<void> {
    const db = this.requireWritable();
    const now = Math.floor(Date.now() / 1000);
    await db.exec("BEGIN IMMEDIATE;");
    try {
      await db.run(
        "UPDATE projection_outbox SET status = 'discarded', updated_at = ? WHERE id = ? AND status = 'proposal_written'",
        now,
        params.outboxId
      );
      await db.run(
        "UPDATE projection_outbox SET status = 'superseded', updated_at = ? WHERE note_id = ? AND id < ? AND status = 'proposal_written'",
        now,
        params.noteId,
        params.outboxId
      );
      await db.run(
        `UPDATE notes
         SET acknowledged_disk_hash = ?, acknowledged_note_version = ?
         WHERE id = ? AND version = ? AND deleted_at IS NULL`,
        params.diskHash,
        params.noteVersion,
        params.noteId,
        params.noteVersion
      );
      await db.exec("COMMIT;");
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  public async rollbackNoteToVersion(slug: string, targetVersion: number): Promise<NoteRecord> {
    const db = this.requireWritable();
    const now = Math.floor(Date.now() / 1000);

    await db.exec("BEGIN IMMEDIATE;");
    try {
      const note = await db.get<any>(
        "SELECT * FROM notes WHERE slug = ? AND deleted_at IS NULL",
        slug
      );
      if (!note) {
        throw new Error(`Active note not found for slug "${slug}"`);
      }

      const targetRev = await db.get<any>(
        "SELECT * FROM note_revisions WHERE note_id = ? AND version = ?",
        note.id,
        targetVersion
      );
      if (!targetRev) {
        throw new Error(`Version ${targetVersion} does not exist for note "${slug}"`);
      }

      const newVersion = note.version + 1;
      const histClaims = JSON.parse(targetRev.claims_json || "[]") as NoteClaim[];
      const histCitations = await db.all<any[]>(
        "SELECT * FROM note_citations WHERE note_id = ? AND note_version = ? ORDER BY id ASC",
        note.id,
        targetVersion
      );
      const histEdgeSlugs = await db.all<Array<{ slug: string }>>(
        `SELECT n.slug FROM note_edges e
         JOIN notes n ON n.id = e.to_note_id
         WHERE e.from_note_id = ? AND e.note_version = ? AND n.deleted_at IS NULL`,
        note.id,
        targetVersion
      );

      // Re-render Markdown with the new monotonic version & timestamp so frontmatter matches DB version!
      const tags = String(targetRev.tags_text || "")
        .split(/\s+/)
        .filter(Boolean);
      const { markdown: regeneratedBody, sha256: desiredHash } = renderNoteMarkdown({
        id: note.id,
        slug: targetRev.slug,
        title: targetRev.title,
        kind: targetRev.kind,
        version: newVersion,
        updatedAt: now,
        tags,
        claims: histClaims.map((claim) => ({
          text: claim.text,
          citations: histCitations
            .filter((c) => c.claim_id === claim.claimId)
            .map((c) => ({
              quoteExcerpt: c.quote_excerpt,
              sourceUrl: c.source_url ?? null,
            })),
        })),
        relatedSlugs: histEdgeSlugs.map((e) => e.slug),
      });

      await db.run(
        `UPDATE notes
         SET kind = ?, slug = ?, title = ?, tags_text = ?, body_md = ?, version = ?, updated_at = ?
         WHERE id = ?`,
        targetRev.kind,
        targetRev.slug,
        targetRev.title,
        targetRev.tags_text,
        regeneratedBody,
        newVersion,
        now,
        note.id
      );

      await db.run(
        `INSERT INTO note_revisions (id, note_id, version, kind, slug, title, tags_text, body_md, claims_json, op_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        crypto.randomUUID(),
        note.id,
        newVersion,
        targetRev.kind,
        targetRev.slug,
        targetRev.title,
        targetRev.tags_text,
        regeneratedBody,
        targetRev.claims_json,
        now
      );

      await db.run(
        `INSERT INTO note_citations (note_id, note_version, claim_id, item_revision_id, source_url, quote_excerpt, span_start, span_end)
         SELECT note_id, ?, claim_id, item_revision_id, source_url, quote_excerpt, span_start, span_end
         FROM note_citations
         WHERE note_id = ? AND note_version = ?`,
        newVersion,
        note.id,
        targetVersion
      );

      await db.run(
        `INSERT INTO note_edges (from_note_id, note_version, to_note_id, relation, created_at)
         SELECT from_note_id, ?, to_note_id, relation, ?
         FROM note_edges
         WHERE from_note_id = ? AND note_version = ?`,
        newVersion,
        now,
        note.id,
        targetVersion
      );

      await db.run(
        "UPDATE projection_outbox SET status = 'superseded', updated_at = ? WHERE note_id = ? AND status = 'proposal_written'",
        now,
        note.id
      );

      await db.run(
        `INSERT INTO projection_outbox (
           note_id, note_version, op, target_slug, previous_slug,
           expected_prev_hash, previous_expected_hash, desired_hash,
           status, error_text, created_at, updated_at
         ) VALUES (?, ?, 'upsert', ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
        note.id,
        newVersion,
        targetRev.slug,
        note.last_projected_slug && note.last_projected_slug !== targetRev.slug
          ? note.last_projected_slug
          : null,
        note.last_projected_hash ?? null,
        note.last_projected_slug && note.last_projected_slug !== targetRev.slug
          ? note.last_projected_hash ?? null
          : null,
        desiredHash,
        now,
        now
      );

      await db.exec("COMMIT;");
      const updated = await db.get<any>("SELECT * FROM notes WHERE id = ?", note.id);
      return this.mapNoteRow(updated);
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  public async rebuildFts(): Promise<void> {
    const db = this.requireWritable();
    await db.exec("BEGIN IMMEDIATE;");
    try {
      await db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild');");
      await db.exec("INSERT INTO notes_fts(notes_fts) VALUES('rebuild');");
      await db.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check');");
      await db.exec("INSERT INTO notes_fts(notes_fts) VALUES('integrity-check');");
      await db.exec("COMMIT;");
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  public async recoverExpiredLeases(nowEpochSeconds = Math.floor(Date.now() / 1000)): Promise<number> {
    const db = this.requireWritable();
    const res = await db.run(
      `UPDATE cultivation_ops
       SET status = 'abandoned', error_text = 'Lease expired before completion', updated_at = ?
       WHERE status = 'in_progress' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
      nowEpochSeconds,
      nowEpochSeconds
    );
    return res.changes ?? 0;
  }

  public async getStatus(): Promise<GardenStatus> {
    const db = this.requireDb();
    const sources = await db.all<Array<{ type: SourceType; archived_at: number | null }>>(
      "SELECT type, archived_at FROM sources"
    );
    const byType: Record<SourceType, number> = { url: 0, rss: 0, github: 0, legacy: 0, local: 0 };
    let activeSources = 0;
    for (const s of sources) {
      if (s.archived_at === null) {
        activeSources += 1;
        byType[s.type] += 1;
      }
    }

    const itemsTotal = (await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM items"))?.c ?? 0;
    const revTotal = (await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM item_revisions"))?.c ?? 0;
    // Share exact current-revision & active-source predicates with NoteCompiler (no phantom backlog)
    const uncompiled =
      (
        await db.get<{ c: number }>(
          `SELECT COUNT(*) AS c FROM item_revisions ir
           JOIN items i ON i.id = ir.item_id
           JOIN sources s ON s.id = i.source_id
           WHERE i.current_revision_id = ir.id
             AND s.archived_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM cultivation_ops co
               WHERE co.item_revision_id = ir.id
                 AND co.status IN ('in_progress', 'applied', 'skipped', 'quarantined')
             )`
        )
      )?.c ?? 0;
    const quarantined =
      (
        await db.get<{ c: number }>(
          "SELECT COUNT(*) AS c FROM cultivation_ops WHERE status = 'quarantined'"
        )
      )?.c ?? 0;

    const noteCounts = await db.all<Array<{ kind: NoteKind; c: number }>>(
      "SELECT kind, COUNT(*) AS c FROM notes WHERE deleted_at IS NULL GROUP BY kind"
    );
    let clippings = 0;
    let evergreen = 0;
    for (const r of noteCounts) {
      if (r.kind === "clipping") clippings = r.c;
      if (r.kind === "evergreen") evergreen = r.c;
    }

    const proposalsPending = (await this.listProposals()).length;
    const outboxPending =
      (
        await db.get<{ c: number }>(
          "SELECT COUNT(*) AS c FROM projection_outbox WHERE status = 'pending'"
        )
      )?.c ?? 0;
    const outboxFailed =
      (
        await db.get<{ c: number }>(
          "SELECT COUNT(*) AS c FROM projection_outbox WHERE status = 'failed'"
        )
      )?.c ?? 0;

    return {
      sources: { total: sources.length, active: activeSources, byType },
      items: {
        total: itemsTotal,
        revisions: revTotal,
        uncompiledRevisions: uncompiled,
        quarantinedRevisions: quarantined,
      },
      notes: { active: clippings + evergreen, clippings, evergreen },
      proposals: { pending: proposalsPending },
      outbox: { pending: outboxPending, failed: outboxFailed },
    };
  }

  public getRawDbForTesting(): Database<sqlite3.Database, sqlite3.Statement> {
    return this.requireDb();
  }

  private mapSourceRow(row: any): SourceRecord {
    return {
      id: row.id,
      type: row.type,
      canonicalKey: row.canonical_key,
      visibility: row.visibility,
      name: row.name,
      config: JSON.parse(row.config_json || "{}"),
      cursor: row.cursor ?? null,
      cursorGeneration: row.cursor_generation,
      lastFetchedAt: row.last_fetched_at ?? null,
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
    };
  }

  private mapNoteRow(row: any): NoteRecord {
    return {
      id: row.id,
      kind: row.kind,
      visibility: row.visibility,
      sourceItemId: row.source_item_id ?? null,
      slug: row.slug,
      title: row.title,
      tags: row.tags_text ? String(row.tags_text).split(/\s+/).filter(Boolean) : [],
      bodyMd: row.body_md,
      version: row.version,
      lastProjectedHash: row.last_projected_hash ?? null,
      lastProjectedSlug: row.last_projected_slug ?? null,
      acknowledgedDiskHash: row.acknowledged_disk_hash ?? null,
      acknowledgedNoteVersion: row.acknowledged_note_version ?? null,
      deletedAt: row.deleted_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapOutboxRow(row: any): OutboxRecord {
    return {
      id: row.id,
      noteId: row.note_id,
      noteVersion: row.note_version,
      op: row.op,
      targetSlug: row.target_slug,
      previousSlug: row.previous_slug ?? null,
      expectedPrevHash: row.expected_prev_hash ?? null,
      previousExpectedHash: row.previous_expected_hash ?? null,
      desiredHash: row.desired_hash ?? null,
      status: row.status,
      errorText: row.error_text ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

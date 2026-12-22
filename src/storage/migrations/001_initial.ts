export interface Migration {
  version: number;
  sql: string;
}

export const MIGRATION_001_INITIAL: Migration = {
  version: 1,
  sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('url', 'rss', 'github')),
  canonical_key TEXT NOT NULL UNIQUE,
  visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public', 'private')),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  cursor TEXT,
  cursor_generation INTEGER NOT NULL DEFAULT 0,
  last_fetched_at INTEGER,
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE items (
  id TEXT PRIMARY KEY NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  external_id TEXT NOT NULL,
  url TEXT,
  latest_title TEXT NOT NULL DEFAULT '',
  current_revision_id TEXT,
  published_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(source_id, external_id),
  FOREIGN KEY (id, current_revision_id)
    REFERENCES item_revisions(item_id, id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE item_revisions (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
  revision_seq INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  sanitized_text TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  fetched_at INTEGER NOT NULL,
  UNIQUE(item_id, revision_seq),
  UNIQUE(item_id, id)
);

CREATE INDEX idx_item_revisions_item_seq ON item_revisions(item_id, revision_seq DESC);

CREATE TRIGGER trg_item_revisions_no_update BEFORE UPDATE ON item_revisions BEGIN
  SELECT RAISE(ABORT, 'item_revisions is append-only');
END;

CREATE TRIGGER trg_item_revisions_no_delete BEFORE DELETE ON item_revisions BEGIN
  SELECT RAISE(ABORT, 'item_revisions is append-only');
END;

CREATE VIRTUAL TABLE items_fts USING fts5(
  title,
  sanitized_text,
  content='item_revisions',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER trg_item_revisions_ai AFTER INSERT ON item_revisions BEGIN
  INSERT INTO items_fts(rowid, title, sanitized_text)
  VALUES (NEW.rowid, NEW.title, NEW.sanitized_text);
END;

CREATE TABLE notes (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('clipping', 'evergreen')),
  visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public', 'private')),
  source_item_id TEXT REFERENCES items(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  tags_text TEXT NOT NULL DEFAULT '',
  body_md TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  last_projected_hash TEXT,
  last_projected_slug TEXT,
  acknowledged_disk_hash TEXT,
  acknowledged_note_version INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_notes_active_slug ON notes(slug) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX idx_notes_active_clipping_item
  ON notes(source_item_id)
  WHERE kind = 'clipping' AND deleted_at IS NULL AND source_item_id IS NOT NULL;

CREATE TABLE note_revisions (
  id TEXT PRIMARY KEY NOT NULL,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('clipping', 'evergreen')),
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  tags_text TEXT NOT NULL,
  body_md TEXT NOT NULL,
  claims_json TEXT NOT NULL DEFAULT '[]',
  op_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(note_id, version)
);

CREATE TRIGGER trg_note_revisions_no_update BEFORE UPDATE ON note_revisions BEGIN
  SELECT RAISE(ABORT, 'note_revisions is append-only');
END;

CREATE TRIGGER trg_note_revisions_no_delete BEFORE DELETE ON note_revisions BEGIN
  SELECT RAISE(ABORT, 'note_revisions is append-only');
END;

CREATE TABLE note_citations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  note_version INTEGER NOT NULL,
  claim_id TEXT NOT NULL,
  item_revision_id TEXT NOT NULL REFERENCES item_revisions(id) ON DELETE RESTRICT,
  source_url TEXT,
  quote_excerpt TEXT NOT NULL,
  span_start INTEGER NOT NULL CHECK(span_start >= 0),
  span_end INTEGER NOT NULL CHECK(span_end > span_start),
  FOREIGN KEY (note_id, note_version) REFERENCES note_revisions(note_id, version) ON DELETE RESTRICT,
  UNIQUE(note_id, note_version, claim_id, item_revision_id, span_start, span_end)
);

CREATE INDEX idx_note_citations_note_ver ON note_citations(note_id, note_version);
CREATE INDEX idx_note_citations_item_rev ON note_citations(item_revision_id);

CREATE TRIGGER trg_note_citations_no_update BEFORE UPDATE ON note_citations BEGIN
  SELECT RAISE(ABORT, 'note_citations is append-only');
END;

CREATE TRIGGER trg_note_citations_no_delete BEFORE DELETE ON note_citations BEGIN
  SELECT RAISE(ABORT, 'note_citations is append-only');
END;

CREATE TABLE note_edges (
  from_note_id TEXT NOT NULL,
  note_version INTEGER NOT NULL,
  to_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE RESTRICT,
  relation TEXT NOT NULL CHECK(relation IN ('links_to')),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (from_note_id, note_version) REFERENCES note_revisions(note_id, version) ON DELETE RESTRICT,
  PRIMARY KEY (from_note_id, note_version, to_note_id, relation)
);

CREATE INDEX idx_note_edges_to ON note_edges(to_note_id);

CREATE TRIGGER trg_note_edges_no_update BEFORE UPDATE ON note_edges BEGIN
  SELECT RAISE(ABORT, 'note_edges is append-only');
END;

CREATE TRIGGER trg_note_edges_no_delete BEFORE DELETE ON note_edges BEGIN
  SELECT RAISE(ABORT, 'note_edges is append-only');
END;

CREATE TABLE cultivation_ops (
  op_id TEXT PRIMARY KEY NOT NULL,
  item_revision_id TEXT NOT NULL REFERENCES item_revisions(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK(action IN ('PENDING', 'CREATE_NOTE', 'UPDATE_NOTE', 'SKIP_NOISE', 'QUARANTINED')),
  target_note_id TEXT REFERENCES notes(id) ON DELETE RESTRICT,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  status TEXT NOT NULL CHECK(status IN ('in_progress', 'applied', 'skipped', 'quarantined', 'superseded_retry', 'abandoned', 'failed')),
  error_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_cultivation_ops_active_or_terminal
  ON cultivation_ops(item_revision_id)
  WHERE status IN ('in_progress', 'applied', 'skipped', 'quarantined');

CREATE TABLE projection_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  note_version INTEGER NOT NULL,
  op TEXT NOT NULL CHECK(op IN ('upsert', 'delete')),
  target_slug TEXT NOT NULL,
  previous_slug TEXT,
  expected_prev_hash TEXT,
  previous_expected_hash TEXT,
  desired_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'applied', 'proposal_written', 'discarded', 'superseded', 'failed')),
  error_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (note_id, note_version) REFERENCES note_revisions(note_id, version) ON DELETE RESTRICT
);

CREATE INDEX idx_projection_outbox_pending ON projection_outbox(status, id);
CREATE INDEX idx_projection_outbox_note ON projection_outbox(note_id, id);

CREATE VIEW active_notes_view AS
  SELECT rowid, title, body_md, tags_text FROM notes WHERE deleted_at IS NULL;

CREATE VIRTUAL TABLE notes_fts USING fts5(
  title,
  body_md,
  tags_text,
  content='active_notes_view',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER trg_notes_ai AFTER INSERT ON notes WHEN NEW.deleted_at IS NULL BEGIN
  INSERT INTO notes_fts(rowid, title, body_md, tags_text)
  VALUES (NEW.rowid, NEW.title, NEW.body_md, NEW.tags_text);
END;

CREATE TRIGGER trg_notes_au_active AFTER UPDATE ON notes WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body_md, tags_text)
  VALUES ('delete', OLD.rowid, OLD.title, OLD.body_md, OLD.tags_text);
  INSERT INTO notes_fts(rowid, title, body_md, tags_text)
  VALUES (NEW.rowid, NEW.title, NEW.body_md, NEW.tags_text);
END;

CREATE TRIGGER trg_notes_au_soft_delete AFTER UPDATE ON notes WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body_md, tags_text)
  VALUES ('delete', OLD.rowid, OLD.title, OLD.body_md, OLD.tags_text);
END;

CREATE TRIGGER trg_notes_au_restore AFTER UPDATE ON notes WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL BEGIN
  INSERT INTO notes_fts(rowid, title, body_md, tags_text)
  VALUES (NEW.rowid, NEW.title, NEW.body_md, NEW.tags_text);
END;
`,
};

export const ALL_MIGRATIONS: Migration[] = [MIGRATION_001_INITIAL];

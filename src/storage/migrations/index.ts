import { MIGRATION_001_INITIAL, type Migration } from "./001_initial.js";

// SQLite requires rebuilding the parent table to widen its type constraint.
const legacySources: Migration = {
  version: 2,
  sql: `
CREATE TABLE sources_v2 (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('url', 'rss', 'github', 'legacy')),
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

INSERT INTO sources_v2 SELECT * FROM sources;
DROP TABLE sources;
ALTER TABLE sources_v2 RENAME TO sources;
`,
};

const localSources: Migration = {
  version: 3,
  sql: `
CREATE TABLE sources_v3 (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('url', 'rss', 'github', 'legacy', 'local')),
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

INSERT INTO sources_v3 SELECT * FROM sources;
DROP TABLE sources;
ALTER TABLE sources_v3 RENAME TO sources;
`,
};

export const ALL_MIGRATIONS = [MIGRATION_001_INITIAL, legacySources, localSources];

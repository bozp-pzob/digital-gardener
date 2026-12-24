# CLAUDE.md

Guidance for coding agents working in `digital-gardener` (v2.1).

## Project Overview

Digital Gardener is a local-first TypeScript CLI (Node.js ≥ 22.12, ESM garden CLI and CommonJS collection runners) that compiles local files/directories (Markdown/Obsidian, TXT, JSON, CSV, PDF), URLs, RSS/Atom feeds, and public GitHub repos into living, citation-grounded Markdown notes (`./garden/`), backed by an append-only SQLite ledger with synchronized FTS5 search, incremental filesystem watching (`watch`), a read-only stdio MCP server, and a static GitHub Pages publisher compatible with `digitalgardener.io/explore`.

## Commands

```bash
npm run typecheck   # Strict tsc --noEmit (must exit 0)
npm run build       # Strict tsc -> dist/
npm test            # Vitest suite (security, storage/projector, sources, compiler, MCP/publish)
```

The trusted collection runners in `src/index.ts` and `src/historical.ts` use the original plugin system and dotenv. The garden CLI must keep its separate security boundary. Its legacy importer reads SQLite and declarative source metadata only.

## Garden CLI Architecture Invariants (Do Not Break)

1. **Strict `stderr`-only diagnostics:** Never write logs to `process.stdout` (reserved for `--json` output and MCP stdio JSON-RPC).
2. **Authoritative SQLite ledger (`src/storage/GardenStorage.ts`):**
   - Always enable `PRAGMA trusted_schema = OFF`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`.
   - Writers additionally set `PRAGMA recursive_triggers = ON`, `PRAGMA journal_mode = WAL`, `PRAGMA secure_delete = ON`.
   - `item_revisions`, `note_revisions`, `note_citations`, and `note_edges` are strictly append-only (enforced by triggers). Never run `INSERT OR REPLACE` against them.
   - `notes_fts` is backed by `active_notes_view` so `rebuild` excludes soft-deleted rows.
   - Read-only MCP opens SQLite with `OPEN_READONLY` and never runs migrations or outbox replay.
3. **Crash-safe projection (`src/storage/MarkdownProjector.ts`):**
   - All `./garden/<slug>.md` writes flow through `projection_outbox` with atomic `wx` + `fsync` + `rename`.
   - Never overwrite human-modified files; write conflicts to `.garden-proposals/<slug>.md`.
4. **Security boundaries (`src/core/`):**
   - All untrusted source fetches MUST use `safeFetch` (`ipaddr.js` unicast allowlist, IP-literal + DNS check, direct `undici.Agent`, max 3 redirects, no `https→http` downgrade, post-decompression cap). Never use `rss-parser`'s `parseURL()`.
   - Never add `dotenv` or load `.env` from CWD. Never allow `garden.config.json` to specify `llm` or `baseURL`. Pin `OPENAI_API_KEY` to `api.openai.com`, `OPENROUTER_API_KEY` to `openrouter.ai`, and `DIGITAL_GARDENER_GITHUB_TOKEN` to `api.github.com`.
   - Always escape untrusted inline text with `escapeMarkdownInline` (`\` first, newlines collapsed, HTML/backticks/tildes/brackets escaped).
   - `StaticPublisher` exports strictly from DB `visibility = 'public'` snapshots into a staging dir, scans exact staged bytes for secrets, then swaps atomically.
   - Local file sources (`src/sources/LocalFileSource.ts`, `src/sources/LocalWatcher.ts`) default to `visibility = 'private'`, enforce `.gardenignore` + symlink-escape/loop protection, and refuse self-ingestion of `./garden/`, `.digital-gardener/`, and `.garden-proposals/`.

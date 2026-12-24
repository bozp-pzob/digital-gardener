# Digital Gardener

Digital Gardener 2.1 provides two command-line workflows. The collection runners use existing plugin configurations and SQLite databases. The garden CLI turns local files, Obsidian vaults, collected material, web pages, RSS feeds and GitHub repositories into searchable Markdown notes.

## Existing installations

Use Node.js 22.12 or newer. Keep your existing `.env`, `config/*.json`, plugins and databases in place. Back up local changes before upgrading. From the repository root, install dependencies and check the configuration before collecting anything.

```bash
npm ci
npm run build
npm start -- --source=elizaos.json --check-config
npm start -- --source=hyperfy-discord.json --check-config
```

The check loads plugin code and initializes constructors. Use trusted plugins and supply the environment variables their constructors need. It skips collection, storage initialization and generation. See `.env.example` for variable names.

| Command | Purpose |
| --- | --- |
| `npm start -- --source=sources.json` | Run the compiled pipeline. The default config is `sources.json`. |
| `npm run dev -- --source=elizaos.json` | Run the pipeline from TypeScript. |
| `npm run historical -- --source=hyperfy-discord.json --date=2026-01-25 --onlyFetch` | Backfill one day without generating summaries. |
| `npm run historical -- --help` | Show date ranges, media and output options. |
| `npm run garden -- --help` | Show garden commands without loading pipeline plugins or the repository's `.env`. |

The collection runners retain `settings.runOnce`, source and generator intervals in milliseconds, and `process.env.NAME` parameters. Place custom plugins in the corresponding directory under `src/plugins/` and rebuild before running compiled code. Collection and generation may contact external services and use paid providers. No frontend or API server is required.

## Import an existing collection into a private garden

This step is optional. Use a separate local workspace outside any public Git checkout. Run these commands from the repository root.

```bash
npm run garden -- --dir "$HOME/my-garden" init
npm run garden -- --dir "$HOME/my-garden" import-legacy config/elizaos.json
npm run garden -- --dir "$HOME/my-garden" search "discord"
```

The importer reads the configured SQLite file in read-only mode. Relative paths in `config/*.json` resolve from the project's root. Pass `--database /path/to/copy.sqlite` to override the path or select one of several stores. The importer records source names and plugin types, skips secrets and plugin execution, and imports items and summaries as private clippings. Operational data such as cursors and channel registries stays in the original database.

Repeat the command after collection to pick up changes. Imports identify records by database path, table and row ID. Use the same path on each run. Deleted rows remain in the garden's history. Garden `update` skips fetching these local snapshots. The original runner remains responsible for scheduling and ingestion.

**Private notes are excluded from static publishing.** Local Markdown files, search and MCP can still expose their contents. Keep the workspace private. Configuring a hosted model for garden updates can send imported content to that provider.

## 60-Second Quickstart (Zero API Keys Required)

Run these commands from the repository after installing dependencies.

```bash
# 1. Initialize a workspace (creates garden.config.json, .digital-gardener/garden.sqlite, ./garden/)
npm run garden -- init

# 2. Add a local directory, Obsidian vault, PDF, web article, RSS/Atom feed, or public GitHub repo
#    Immediately writes Obsidian-compatible clippings into ./garden/ and indexes into SQLite FTS5
npm run garden -- add ./docs
npm run garden -- add ~/obsidian-vault
npm run garden -- add ./research-paper.pdf
npm run garden -- add https://www.sqlite.org/fts5.html
npm run garden -- add https://simonwillison.net/atom/everything/
npm run garden -- add github:bozp-pzob/digital-gardener

# 3. Search locally offline (zero LLM required)
npm run garden -- search "external content triggers"

# 4. Watch local folders incrementally for edits and additions
npm run garden -- watch ./docs

# 5. Export a clean static site (index.html + reader.js + notes/*.md + garden.json)
npm run garden -- publish --out ./dist-garden
```

### Local Files, Obsidian Vaults & `.gardenignore`

Local sources support **Markdown (`.md`, `.markdown`), plain text (`.txt`), JSON (`.json`), CSV (`.csv`), and PDF (`.pdf`)** files — either as individual files or recursive directories:

- **Private by default:** Local sources are stored with `visibility: "private"` and automatically excluded from `publish`. Pass `--public` to `add` or `watch` only when you intend to publish a local folder.
- **Obsidian vault compatible:** Parses YAML frontmatter (`title`, `tags`, `aliases`), extracts inline `#tags`, normalizes `[[wikilinks]]`, strips `%% comments %%`, and automatically skips `.obsidian/` and `.trash/`.
- **`.gardenignore`:** Place a `.gardenignore` file (standard `.gitignore` syntax) inside any ingested folder or workspace root to exclude files or subdirectories. Built-in guards also skip `.git/`, `node_modules/`, `.env*`, `./garden/`, symlinks escaping the root, and binary files.
- **Incremental change detection & watching:** Raw SHA-256 content hashing skips unchanged files (including PDFs), tracks `A → B → A` reversions, and soft-deletes clippings when local files are removed. Run `digital-gardener watch [path]` to keep your garden synced in real time (or `--once` for a single sync pass).

---

## Merging Sources Into Living Evergreen Notes (Optional LLM)

`update` re-fetches active web, feed and GitHub sources and refreshes clippings first. It **never** silently spends an ambient `OPENAI_API_KEY`. To compile clippings into merged, citation-grounded evergreen notes, configure an explicit provider in `~/.config/digital-gardener/config.json`:

```json
{
  "llm": {
    "provider": "ollama",
    "baseURL": "http://127.0.0.1:11434/v1",
    "model": "llama3.1"
  }
}
```

Or pass an explicit hosted provider (`openai` or `openrouter`):

```bash
npm run garden -- update --dry-run
npm run garden -- update --provider openai --model gpt-4o-mini --max-requests 15
```

- Every new claim requires at least one verbatim `quoteExcerpt` verified against the stored source text (`span_start..span_end`). *(This provides verifiable source grounding — proving each quote exists in the source — rather than an absolute guarantee against misinterpretation.)*
- When two related clippings merge into one evergreen note, both clippings are cleanly absorbed so `./garden/` stays deduplicated.
- If you hand-edit a file in `./garden/`, Digital Gardener **never overwrites your prose** — it writes the update to `.garden-proposals/<slug>.md` so you can run `proposals accept <slug>` or `proposals discard <slug>`.

---

## Connect to Claude Code, Cursor, or Codex (Read-Only MCP)

Add Digital Gardener as a local **read-only** MCP server (`search`, `read_note`, `list_notes`):

```json
{
  "mcpServers": {
    "digital-gardener": {
      "command": "npx",
      "args": ["-y", "digital-gardener@2.0.0", "mcp", "--dir", "/absolute/path/to/your/garden"]
    }
  }
}
```

### Security Note on Coding Agents
Harvested web pages, RSS posts, and GitHub releases are **untrusted external content**. Even though Digital Gardener’s MCP server is strictly **read-only**, opens SQLite with `OPEN_READONLY` and `PRAGMA trusted_schema = OFF`, escapes FTS5 queries, strips invisible Unicode, defangs links, and tags all outputs with `trust: "untrusted_external"`, pointing a coding agent that has shell/network tools at untrusted web text is the classic *lethal trifecta*. Run coding agents in sandboxes/containers with appropriate tool confirmation rules.

---

## Publish to GitHub Pages & `digitalgardener.io`

Copy [templates/github-pages-publish.yml](./templates/github-pages-publish.yml) into `.github/workflows/garden.yml`:
1. **`build`** (read-only repo perms) refreshes sources, runs `publish`, and uploads the bundle.
2. **`open-pr`** (scheduled runs, zero LLM secrets) opens a review Pull Request so you inspect changes before deploying.
3. **`deploy`** (push to `main` only, zero secrets) deploys `./dist-garden` (`index.html`, `reader.js`, `notes/<slug>.md`, `garden.json`) to GitHub Pages.

Once deployed, submit `{your-homepage}/garden.json` to [`digitalgardener.io/explore`](https://digitalgardener.io/explore).

---

## CLI Reference

| Command | What it does |
| :--- | :--- |
| `digital-gardener init` | Initialize workspace, SQLite DB, `./garden/`, and safe `.gitignore` |
| `digital-gardener add <target> [--public]` | Add & harvest a local file/directory, Obsidian vault, URL, RSS/Atom feed, or `github:owner/repo` (writes zero-key clipping; local sources default to private) |
| `digital-gardener watch [path] [--once] [--debounce <ms>]` | Watch local sources incrementally and project changes in real time |
| `digital-gardener search <query>` | Local FTS5 search (`--scope notes\|items\|all`, `--json`) |
| `digital-gardener update` | Re-fetch active sources, update clippings, and compile evergreen notes (requires explicit LLM) |
| `digital-gardener status` | Show active sources, compile backlog, notes, and pending proposals |
| `digital-gardener proposals list\|accept\|discard` | Review or resolve human-edit conflict proposals |
| `digital-gardener rollback <slug> --to-version <n>` | Restore a historical snapshot as a new monotonic revision |
| `digital-gardener publish --out ./dist-garden` | Export public-only DB snapshot (`index.html`, `reader.js`, `notes/*.md`, `garden.json`) with secret-scan gate |
| `digital-gardener mcp [--dir <path>]` | Start read-only stdio MCP server |
| `digital-gardener doctor [--reconcile] [--rebuild-fts] [--recover-leases]` | Replay pending outbox, rebuild FTS5, recover crashed leases |

---

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

The original collection application is archived at `archive/ai-news`.

## License

MIT

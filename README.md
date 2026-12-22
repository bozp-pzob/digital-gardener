# Digital Gardener

**Compile URLs, RSS feeds, and GitHub repos into living, citation-grounded Markdown notes (`./garden/`) — searchable locally with zero API keys, readable by Claude Code / Cursor / Codex via read-only MCP, and publishable to GitHub Pages + [`digitalgardener.io`](https://digitalgardener.io).**

Instead of dumping throwaway daily summaries or messy vector chunks, Digital Gardener maintains a **local SQLite ledger** with synchronized FTS5 search and projects clean, Obsidian- and Quartz-compatible Markdown files where every synthesized claim is grounded in a verified quote span from a stored source revision.

---

## 60-Second Quickstart (Zero API Keys Required)

Requires **Node.js ≥ 22.12.0**.

```bash
# 1. Initialize a workspace (creates garden.config.json, .digital-gardener/garden.sqlite, ./garden/)
npx digital-gardener init

# 2. Add a web article, RSS/Atom feed, or public GitHub repo
#    Immediately writes Obsidian-compatible clippings into ./garden/ and indexes into SQLite FTS5
npx digital-gardener add https://www.sqlite.org/fts5.html
npx digital-gardener add https://simonwillison.net/atom/everything/
npx digital-gardener add github:bozp-pzob/digital-gardener

# 3. Search locally offline (zero LLM required)
npx digital-gardener search "external content triggers"

# 4. Export a clean static site (index.html + reader.js + notes/*.md + garden.json)
npx digital-gardener publish --out ./dist-garden
```

---

## Merging Sources Into Living Evergreen Notes (Optional LLM)

`update` always re-fetches active sources and refreshes clippings first. It **never** silently spends an ambient `OPENAI_API_KEY`. To compile clippings into merged, citation-grounded evergreen notes, configure an explicit provider in `~/.config/digital-gardener/config.json`:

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
npx digital-gardener update --dry-run
npx digital-gardener update --provider openai --model gpt-4o-mini --max-requests 15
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
      "args": ["-y", "digital-gardener@1.0.0", "mcp", "--dir", "/absolute/path/to/your/garden"]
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
| `digital-gardener add <target>` | Add & harvest a URL, RSS/Atom feed, or `github:owner/repo` (writes zero-key clipping) |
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

*(The legacy pre-v1 `ai-news` codebase is preserved on the `archive/ai-news` git tag.)*

## License

MIT

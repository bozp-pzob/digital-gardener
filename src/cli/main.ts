#!/usr/bin/env node
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { NoteCompiler } from "../compiler/NoteCompiler.js";
import { OpenAICompatClient, type LlmProviderName } from "../compiler/OpenAICompatClient.js";
import {
  assertNotSymlinkIfExists,
  discoverGardenRoot,
  getGardenPaths,
  loadUserConfig,
  writeProjectConfig,
  type ProjectConfig,
} from "../core/config.js";
import { assertValidSlug } from "../core/slug.js";
import { runStdioMcpServer } from "../mcp/server.js";
import { publishStaticGarden } from "../publish/StaticPublisher.js";
import { addAndHarvestSource, refreshActiveSources } from "../sources/harvest.js";
import { importLegacy, readLegacyConfig } from "../sources/legacyImport.js";
import { startLocalWatcher } from "../sources/LocalWatcher.js";
import { GardenStorage } from "../storage/GardenStorage.js";
import { MarkdownProjector } from "../storage/MarkdownProjector.js";
import { createLogger } from "./logger.js";

const GITIGNORE_REQUIRED_ENTRIES = [
  ".digital-gardener/",
  "*.sqlite",
  "*.sqlite-wal",
  "*.sqlite-shm",
  ".garden-proposals/",
  ".env*",
];

function detectGitHubGardenId(rootDir: string): string {
  try {
    const remote = execSync("git config --get remote.origin.url", {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    const match = remote.match(/github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i);
    if (match) {
      return `github:${match[1]}/${match[2]}`;
    }
  } catch {
    // not a git repo or no GitHub origin
  }
  return `local/${path.basename(rootDir)}`;
}

function ensureSafeGitignore(rootDir: string): void {
  const gitignorePath = path.join(rootDir, ".gitignore");
  const exists = assertNotSymlinkIfExists(gitignorePath);
  const existing = exists ? fs.readFileSync(gitignorePath, "utf8") : "";
  const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const toAdd = GITIGNORE_REQUIRED_ENTRIES.filter((entry) => !existingLines.has(entry));
  if (toAdd.length === 0) return;
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  fs.writeFileSync(gitignorePath, `${existing}${prefix}${toAdd.join("\n")}\n`, "utf8");
}

function requireGardenRoot(explicitDir?: string): string {
  const root = discoverGardenRoot(process.cwd(), explicitDir);
  if (!root) {
    throw new Error(
      'No Digital Gardener workspace found. Run "digital-gardener init" first or pass --dir <path>.'
    );
  }
  return root;
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("digital-gardener")
    .description("Local-first CLI that compiles local documents, Obsidian vaults, URLs, RSS feeds, and GitHub repos into living, citation-grounded Markdown notes.")
    .version("2.1.0")
    .option("--dir <path>", "Explicit garden workspace directory")
    .option("--verbose", "Enable verbose diagnostic logs to stderr", false);

  program
    .command("init")
    .description("Initialize a new Digital Gardener workspace (zero API keys required)")
    .option("--title <title>", "Garden title")
    .option("--homepage <url>", "Public homepage URL for static publishing")
    .action(async (cmdOpts: { title?: string; homepage?: string }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = path.resolve(globalOpts.dir ?? process.cwd());
      const paths = getGardenPaths(rootDir);

      fs.mkdirSync(paths.stateDir, { recursive: true });
      fs.mkdirSync(paths.notesDir, { recursive: true });
      ensureSafeGitignore(rootDir);

      if (!assertNotSymlinkIfExists(paths.configPath)) {
        const config: ProjectConfig = {
          id: detectGitHubGardenId(rootDir),
          title: cmdOpts.title ?? path.basename(rootDir),
          description: "Continuously cultivated Markdown knowledge garden.",
          ...(cmdOpts.homepage ? { homepage: cmdOpts.homepage } : {}),
        };
        writeProjectConfig(rootDir, config);
      }

      const storage = new GardenStorage(paths.dbPath);
      await storage.open();
      await storage.close();

      logger.success(`Initialized Digital Gardener workspace at ${rootDir}`);
      logger.info(`  Config:   ${paths.configPath}`);
      logger.info(`  Database: ${paths.dbPath}`);
      logger.info(`  Notes:    ${paths.notesDir}`);
    });

  program
    .command("import-legacy <config>")
    .description("Import a trusted pipeline's SQLite items and summaries as private garden notes")
    .option("--database <path>", "Override the pipeline SQLite path")
    .action(async (config: string, opts: { database?: string }) => {
      const paths = getGardenPaths(requireGardenRoot(program.opts().dir));
      const input = readLegacyConfig(config, opts.database);
      const storage = new GardenStorage(paths.dbPath);
      const logger = createLogger();
      await storage.open();
      try {
        const totals = await importLegacy(storage, input);
        const projector = new MarkdownProjector({ storage, ...paths, logger });
        const projection = await projector.reconcilePending();
        if (projection.failed) throw new Error("Projection incomplete. Run doctor --reconcile.");
        logger.success(`Private import: ${totals.newItems} new items, ${totals.newRevisions} new revisions, ${totals.unchanged} unchanged, ${totals.skipped} skipped.`);
        logger.info("Private Markdown is visible on disk. Keep the workspace out of public Git repositories.");
      } finally {
        await storage.close();
      }
    });

  program
    .command("add <target>")
    .description("Add and harvest a local file/directory, Obsidian vault, URL, RSS/Atom feed, or github:owner/repo (projects zero-key clippings immediately)")
    .option("--allow-http", "Allow plain http:// URLs (still enforces public IP allowlist)", false)
    .option("--public", "Mark a newly added local source as public (local sources default to private)", false)
    .action(async (target: string, cmdOpts: { allowHttp?: boolean; public?: boolean }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);

      const storage = new GardenStorage(paths.dbPath);
      await storage.open();
      try {
        const projector = new MarkdownProjector({
          storage,
          notesDir: paths.notesDir,
          proposalsDir: paths.proposalsDir,
          logger,
        });

        const result = await addAndHarvestSource({
          rawTarget: target,
          storage,
          projector,
          logger,
          allowHttp: cmdOpts.allowHttp,
          workspaceRoot: rootDir,
          visibility: cmdOpts.public ? "public" : undefined,
        });

        logger.success(
          `Harvested ${result.source.name} (${result.source.type}, ${result.source.visibility}): ${result.harvest.newRevisions} new revision(s), ${result.harvest.unchangedItems} unchanged` +
            (result.harvest.deletedClippings > 0
              ? `, ${result.harvest.deletedClippings} removed.`
              : ".")
        );
        logger.info(
          `Projected ${result.projection.applied} note(s) into ${paths.notesDir}` +
            (result.projection.proposalsWritten > 0
              ? ` (${result.projection.proposalsWritten} proposal(s) written to .garden-proposals/)`
              : "")
        );

        for (const hint of result.hintedFeedUrls) {
          logger.info(`Hint: this page advertises a feed — add it explicitly with: digital-gardener add rss:${hint}`);
        }
      } finally {
        await storage.close();
      }
    });

  program
    .command("search <query>")
    .description("Search compiled notes and harvested items locally via SQLite FTS5 (zero LLM required)")
    .option("--scope <scope>", "Search scope: all | notes | items", "all")
    .option("--limit <n>", "Maximum results (1-50)", "10")
    .option("--json", "Output JSON to stdout", false)
    .action(async (query: string, cmdOpts: { scope: string; limit: string; json?: boolean }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);

      const scope =
        cmdOpts.scope === "notes" || cmdOpts.scope === "items" ? cmdOpts.scope : "all";
      const limit = Number.parseInt(cmdOpts.limit, 10);

      const storage = new GardenStorage(paths.dbPath, { readOnly: true });
      await storage.open();
      try {
        const hits = await storage.search(query, { scope, limit });
        if (cmdOpts.json) {
          process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
          return;
        }
        if (hits.length === 0) {
          logger.info("No matches found.");
          return;
        }
        for (const hit of hits) {
          const prefix = hit.type === "note" ? `[${hit.kind}:${hit.slug}]` : `[item:${hit.id.slice(0, 8)}]`;
          process.stdout.write(`${prefix} ${hit.title}\n  ${hit.snippet}\n`);
        }
      } finally {
        await storage.close();
      }
    });

  program
    .command("status")
    .description("Show active sources, uncompiled backlog, notes, and pending proposals")
    .option("--json", "Output JSON to stdout", false)
    .action(async (cmdOpts: { json?: boolean }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);

      const storage = new GardenStorage(paths.dbPath, { readOnly: true });
      await storage.open();
      try {
        const status = await storage.getStatus();
        if (cmdOpts.json) {
          process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          [
            `Workspace: ${rootDir}`,
            `Sources:   ${status.sources.active} active (local: ${status.sources.byType.local}, url: ${status.sources.byType.url}, rss: ${status.sources.byType.rss}, github: ${status.sources.byType.github}, legacy: ${status.sources.byType.legacy})`,
            `Items:     ${status.items.total} items, ${status.items.revisions} revisions (${status.items.uncompiledRevisions} waiting to compile, ${status.items.quarantinedRevisions} quarantined)`,
            `Notes:     ${status.notes.active} active (${status.notes.clippings} clippings, ${status.notes.evergreen} evergreen)`,
            `Proposals: ${status.proposals.pending} pending`,
            `Outbox:    ${status.outbox.pending} pending, ${status.outbox.failed} failed`,
          ].join("\n") + "\n"
        );
      } finally {
        await storage.close();
      }
    });

  const proposalsCmd = program
    .command("proposals")
    .description("Manage human-edit conflict proposals in .garden-proposals/");

  proposalsCmd
    .command("list")
    .description("List pending proposals")
    .action(async () => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);

      const storage = new GardenStorage(paths.dbPath, { readOnly: true });
      await storage.open();
      try {
        const proposals = await storage.listProposals();
        if (proposals.length === 0) {
          logger.info("No pending proposals.");
          return;
        }
        for (const p of proposals) {
          process.stdout.write(
            `${p.slug} (v${p.noteVersion}) -> .garden-proposals/${p.slug}.md\n`
          );
        }
      } finally {
        await storage.close();
      }
    });

  proposalsCmd
    .command("accept <slug>")
    .description("Back up your human-edited file and apply the proposed note update")
    .action(async (slug: string) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);
      assertValidSlug(slug);

      const storage = new GardenStorage(paths.dbPath);
      await storage.open();
      try {
        const projector = new MarkdownProjector({
          storage,
          notesDir: paths.notesDir,
          proposalsDir: paths.proposalsDir,
          logger,
        });
        const { backupPath } = await projector.acceptProposal(slug);
        logger.success(`Accepted proposal for garden/${slug}.md`);
        if (backupPath) {
          logger.info(`Previous file backed up to ${backupPath}`);
        }
      } finally {
        await storage.close();
      }
    });

  proposalsCmd
    .command("discard <slug>")
    .description("Keep your human-edited file and silence this proposal until the next note version")
    .action(async (slug: string) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);
      assertValidSlug(slug);

      const storage = new GardenStorage(paths.dbPath);
      await storage.open();
      try {
        const projector = new MarkdownProjector({
          storage,
          notesDir: paths.notesDir,
          proposalsDir: paths.proposalsDir,
          logger,
        });
        await projector.discardProposal(slug);
        logger.success(`Discarded proposal for garden/${slug}.md (your local edits were preserved).`);
      } finally {
        await storage.close();
      }
    });

  program
    .command("rollback <slug>")
    .description("Create a new monotonic revision restoring a note to a previous version")
    .requiredOption("--to-version <n>", "Historical version number to restore")
    .action(async (slug: string, cmdOpts: { toVersion: string }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);
      assertValidSlug(slug);

      const version = Number.parseInt(cmdOpts.toVersion, 10);
      if (!Number.isInteger(version) || version < 1) {
        throw new Error(`Invalid --to-version "${cmdOpts.toVersion}"`);
      }

      const storage = new GardenStorage(paths.dbPath);
      await storage.open();
      try {
        const updated = await storage.rollbackNoteToVersion(slug, version);
        const projector = new MarkdownProjector({
          storage,
          notesDir: paths.notesDir,
          proposalsDir: paths.proposalsDir,
          logger,
        });
        await projector.reconcilePending();
        logger.success(`Rolled back "${slug}" to version ${version} (recorded as new version ${updated.version}).`);
      } finally {
        await storage.close();
      }
    });

  program
    .command("update")
    .description("Re-fetch all active sources, refresh clippings, and optionally compile evergreen notes with an explicit LLM")
    .option("--no-fetch", "Skip re-fetching active sources before compiling")
    .option("--allow-http", "Allow plain http:// URLs when fetching (still enforces public IP allowlist)", false)
    .option("--dry-run", "Preview compiler proposals without mutating notes", false)
    .option("--provider <provider>", "Explicit LLM provider: openai | openrouter | ollama | custom")
    .option("--model <model>", "Explicit LLM model name")
    .option("--base-url <url>", "Explicit custom LLM base URL (for ollama/custom only)")
    .option("--max-requests <n>", "Maximum LLM requests for this run", "25")
    .option("--max-tokens <n>", "Maximum total tokens for this run", "100000")
    .option("--max-cost-usd <usd>", "Maximum estimated spend in USD", "1.0")
    .option("--allow-unknown-cost", "Allow models whose token pricing is unknown", false)
    .option("--retry-quarantined", "Retry previously quarantined revisions", false)
    .action(
      async (cmdOpts: {
        fetch: boolean;
        allowHttp?: boolean;
        dryRun?: boolean;
        provider?: string;
        model?: string;
        baseUrl?: string;
        maxRequests: string;
        maxTokens: string;
        maxCostUsd: string;
        allowUnknownCost?: boolean;
        retryQuarantined?: boolean;
      }) => {
        const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
        const logger = createLogger({ verbose: globalOpts.verbose });
        const rootDir = requireGardenRoot(globalOpts.dir);
        const paths = getGardenPaths(rootDir);

        // Dry-run MUST open SQLite read-only and never fetch/mutate DB or ./garden/ files!
        const storage = new GardenStorage(paths.dbPath, { readOnly: Boolean(cmdOpts.dryRun) });
        await storage.open();
        try {
          const projector = new MarkdownProjector({
            storage,
            notesDir: paths.notesDir,
            proposalsDir: paths.proposalsDir,
            logger,
          });

          if (cmdOpts.fetch && !cmdOpts.dryRun) {
            const refreshRes = await refreshActiveSources({
              storage,
              projector,
              logger,
              allowHttp: cmdOpts.allowHttp,
              workspaceRoot: rootDir,
            });
            logger.info(
              `Refreshed ${refreshRes.refreshedSources} source(s): ${refreshRes.totalNewRevisions} new revision(s), ${refreshRes.projection.applied} clipping(s) projected.`
            );
          } else if (cmdOpts.dryRun && cmdOpts.fetch) {
            logger.info("[dry-run] Skipping persistent source fetch; previewing compilation over existing uncompiled revisions.");
          }

          // LLM opt-in MUST come strictly from user config (~/.config/digital-gardener/config.json) or CLI flags — NEVER from project garden.config.json or ambient OPENAI_API_KEY!
          const userConfig = loadUserConfig();
          const chosenProvider = (cmdOpts.provider ?? userConfig.llm?.provider) as LlmProviderName | undefined;
          const chosenModel = cmdOpts.model ?? userConfig.llm?.model;
          const chosenBaseUrl = cmdOpts.baseUrl ?? userConfig.llm?.baseURL;

          if (!chosenProvider) {
            const status = await storage.getStatus();
            logger.info(
              `No LLM configured — skipping evergreen compilation (${status.items.uncompiledRevisions} revision(s) waiting; clippings are updated in ./garden/).`
            );
            logger.info(
              `To enable local compilation with Ollama, add to ~/.config/digital-gardener/config.json:\n  { "llm": { "provider": "ollama", "baseURL": "http://127.0.0.1:11434/v1", "model": "llama3.1" } }`
            );
            return;
          }

          if (!chosenModel) {
            throw new Error(
              `Provider "${chosenProvider}" requires a model (set --model or "llm.model" in ~/.config/digital-gardener/config.json).`
            );
          }

          const llmClient = new OpenAICompatClient({
            provider: chosenProvider,
            model: chosenModel,
            customBaseURL: chosenBaseUrl,
          });

          const compiler = new NoteCompiler({ storage, llm: llmClient, logger });
          const summary = await compiler.compilePending({
            dryRun: cmdOpts.dryRun,
            maxRequests: Number.parseInt(cmdOpts.maxRequests, 10),
            maxTokens: Number.parseInt(cmdOpts.maxTokens, 10),
            maxCostUsd: Number.parseFloat(cmdOpts.maxCostUsd),
            allowUnknownCost: cmdOpts.allowUnknownCost,
            retryQuarantined: cmdOpts.retryQuarantined,
          });

          if (cmdOpts.dryRun) {
            process.stdout.write(`${JSON.stringify(summary.dryRunProposals, null, 2)}\n`);
            logger.info(
              `[dry-run] Would create ${summary.created}, update ${summary.updated}, skip ${summary.skipped}, quarantine ${summary.quarantined}.`
            );
            return;
          }

          const proj = await projector.reconcilePending();
          logger.success(
            `Compiled ${summary.processed} revision(s): ${summary.created} created, ${summary.updated} updated, ${summary.skipped} skipped, ${summary.quarantined} quarantined (${summary.clippingsAbsorbed} clipping(s) absorbed, ${proj.applied} file op(s) projected).`
          );
        } finally {
          await storage.close();
        }
      }
    );

  program
    .command("publish")
    .description("Export a clean static Digital Garden (index.html, reader.js, notes/*.md, garden.json) from the SQLite snapshot")
    .option("--out <dir>", "Output directory for static garden", "./dist-garden")
    .option("--from-db", "Proceed from DB snapshot even if unresolved proposals exist", false)
    .option("--verify-committed", "Only publish public notes whose exact bytes match committed ./garden/<slug>.md", false)
    .action(async (cmdOpts: { out: string; fromDb?: boolean; verifyCommitted?: boolean }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);

      const storage = new GardenStorage(paths.dbPath, { readOnly: true });
      await storage.open();
      try {
        const res = await publishStaticGarden({
          rootDir,
          outDir: path.resolve(rootDir, cmdOpts.out),
          storage,
          fromDb: cmdOpts.fromDb,
          verifyCommitted: cmdOpts.verifyCommitted,
        });
        logger.success(
          `Published ${res.notesPublished} public note(s) to ${res.outDir} (${res.privateNotesSkipped} private note(s) excluded).`
        );
        logger.info(`Manifest: ${res.manifestPath}`);
      } finally {
        await storage.close();
      }
    });

  program
    .command("mcp")
    .description("Start the read-only stdio MCP server (search, read_note, list_notes)")
    .action(async () => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      await runStdioMcpServer({ dir: globalOpts.dir, verbose: globalOpts.verbose });
    });

  program
    .command("refresh")
    .description("Re-fetch all active sources and update deterministic clippings (zero LLM required)")
    .option("--allow-http", "Allow plain http:// URLs (still enforces public IP allowlist)", false)
    .action(async (cmdOpts: { allowHttp?: boolean }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);

      const storage = new GardenStorage(paths.dbPath);
      await storage.open();
      try {
        const projector = new MarkdownProjector({
          storage,
          notesDir: paths.notesDir,
          proposalsDir: paths.proposalsDir,
          logger,
        });
        const res = await refreshActiveSources({
          storage,
          projector,
          logger,
          allowHttp: cmdOpts.allowHttp,
          workspaceRoot: rootDir,
        });
        logger.success(
          `Refreshed ${res.refreshedSources} source(s): ${res.totalNewRevisions} new revision(s), ${res.projection.applied} note(s) projected.`
        );
      } finally {
        await storage.close();
      }
    });

  program
    .command("watch [target]")
    .description("Watch local files, folders, or Obsidian vaults incrementally and project changes in real time")
    .option("--debounce <ms>", "Debounce window in milliseconds for filesystem events", "300")
    .option("--public", "Mark a newly registered local path as public (defaults to private)", false)
    .option("--once", "Perform a single incremental local sync pass and exit", false)
    .action(async (target: string | undefined, cmdOpts: { debounce: string; public?: boolean; once?: boolean }) => {
      const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
      const logger = createLogger({ verbose: globalOpts.verbose });
      const rootDir = requireGardenRoot(globalOpts.dir);
      const paths = getGardenPaths(rootDir);
      const debounceMs = Number.parseInt(cmdOpts.debounce, 10);

      const storage = new GardenStorage(paths.dbPath);
      await storage.open();

      const projector = new MarkdownProjector({
        storage,
        notesDir: paths.notesDir,
        proposalsDir: paths.proposalsDir,
        logger,
      });

      let sourceIds: string[] | undefined;
      if (target) {
        const added = await addAndHarvestSource({
          rawTarget: target,
          storage,
          projector,
          logger,
          workspaceRoot: rootDir,
          visibility: cmdOpts.public ? "public" : undefined,
        });
        if (added.source.type !== "local") {
          await storage.close();
          throw new Error(`"watch" only supports local file/directory targets (got ${added.source.type}).`);
        }
        sourceIds = [added.source.id];
        logger.success(
          `Initial sync for ${added.source.name} (${added.source.visibility}): ${added.harvest.newRevisions} new revision(s), ${added.projection.applied} note(s) projected.`
        );
      }

      if (cmdOpts.once) {
        try {
          if (!target) {
            const res = await refreshActiveSources({
              storage,
              projector,
              logger,
              workspaceRoot: rootDir,
              sourceTypes: ["local"],
            });
            logger.success(
              `Synced ${res.refreshedSources} local source(s): ${res.totalNewRevisions} new revision(s), ${res.totalDeletedClippings} removed, ${res.projection.applied} note(s) projected.`
            );
          }
        } finally {
          await storage.close();
        }
        return;
      }

      const handle = await startLocalWatcher({
        storage,
        projector,
        logger,
        workspaceRoot: rootDir,
        sourceIds,
        debounceMs: Number.isFinite(debounceMs) ? debounceMs : 300,
      });

      logger.info("Watching for changes... Press Ctrl+C to stop.");

      await new Promise<void>((resolve) => {
        const shutdown = async () => {
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          logger.info("Stopping local watcher...");
          await handle.stop();
          await storage.close();
          resolve();
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });
    });

  program
    .command("doctor")
    .description("Reconcile pending projections, rebuild FTS5 indexes, or recover expired compiler leases")
    .option("--reconcile", "Replay pending projection_outbox rows", false)
    .option("--rebuild-fts", "Rebuild and integrity-check SQLite FTS5 indexes", false)
    .option("--recover-leases", "Mark expired in_progress compiler leases as abandoned", false)
    .action(
      async (cmdOpts: {
        reconcile?: boolean;
        rebuildFts?: boolean;
        recoverLeases?: boolean;
      }) => {
        const globalOpts = program.opts<{ dir?: string; verbose?: boolean }>();
        const logger = createLogger({ verbose: globalOpts.verbose });
        const rootDir = requireGardenRoot(globalOpts.dir);
        const paths = getGardenPaths(rootDir);

        const runAll = !cmdOpts.reconcile && !cmdOpts.rebuildFts && !cmdOpts.recoverLeases;
        const storage = new GardenStorage(paths.dbPath);
        await storage.open();
        try {
          if (runAll || cmdOpts.recoverLeases) {
            const recovered = await storage.recoverExpiredLeases();
            logger.info(`Recovered ${recovered} expired compiler lease(s).`);
          }
          if (runAll || cmdOpts.reconcile) {
            const projector = new MarkdownProjector({
              storage,
              notesDir: paths.notesDir,
              proposalsDir: paths.proposalsDir,
              logger,
            });
            const summary = await projector.reconcilePending({ retryFailed: true });
            logger.info(
              `Outbox reconcile: ${summary.applied} applied, ${summary.proposalsWritten} proposal(s), ${summary.superseded} superseded, ${summary.failed} failed.`
            );
            if (summary.failed > 0) {
              process.exitCode = 1;
            }
          }
          if (runAll || cmdOpts.rebuildFts) {
            await storage.rebuildFts();
            logger.success("FTS5 indexes rebuilt and passed integrity-check.");
          }
        } finally {
          await storage.close();
        }
      }
    );

  return program;
}

function isDirectCliInvocation(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  buildProgram()
    .parseAsync(process.argv)
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[error] ${msg}\n`);
      process.exitCode = 1;
    });
}

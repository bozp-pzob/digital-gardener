import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../cli/logger.js";
import type { SourceRecord } from "../core/types.js";
import type { GardenStorage } from "../storage/GardenStorage.js";
import type { MarkdownProjector } from "../storage/MarkdownProjector.js";
import { isSupportedLocalExtension } from "./extractors.js";
import { createGardenIgnoreMatcher, GARDENIGNORE_FILENAME } from "./gardenIgnore.js";
import { refreshSingleSource } from "./harvest.js";

export interface LocalWatchSyncEvent {
  sourceId: string;
  sourceName: string;
  newItems: number;
  newRevisions: number;
  deletedClippings: number;
  projected: number;
}

export interface LocalWatcherHandle {
  watchedSources: SourceRecord[];
  /** Force an immediate serialized sync pass for all watched sources (useful for tests or manual triggers). */
  syncNow(): Promise<LocalWatchSyncEvent[]>;
  /** Stop all filesystem watchers and wait for any in-flight sync to complete cleanly. */
  stop(): Promise<void>;
}

export interface StartLocalWatcherOptions {
  storage: GardenStorage;
  projector: MarkdownProjector;
  logger: Logger;
  workspaceRoot: string;
  /** Optional subset of local sources to watch; defaults to all active `local` sources in storage. */
  sourceIds?: string[];
  debounceMs?: number;
  onSync?: (event: LocalWatchSyncEvent) => void;
  onError?: (err: Error, source: SourceRecord) => void;
}

function collectSubdirectories(rootDir: string, workspaceRoot: string): string[] {
  const dirs: string[] = [rootDir];
  const matcher = createGardenIgnoreMatcher(rootDir, { workspaceRoot });
  const visited = new Set<string>();

  const walk = (dirPath: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(dirPath);
    } catch {
      return;
    }
    const key = `${stat.dev}:${stat.ino}`;
    if (visited.has(key)) return;
    visited.add(key);

    let entries: string[];
    try {
      entries = fs.readdirSync(dirPath);
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dirPath, entry);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
      const relPosix = path.relative(rootDir, full).split(path.sep).join("/");
      if (matcher.isIgnored(relPosix, true)) continue;
      dirs.push(full);
      walk(full);
    }
  };

  walk(rootDir);
  return dirs;
}

function shouldTriggerForEvent(
  sourceRoot: string,
  isFileSource: boolean,
  filename: string | Buffer | null,
  workspaceRoot: string
): boolean {
  if (!filename) return true;
  const relRaw = typeof filename === "string" ? filename : filename.toString("utf8");
  const relPosix = relRaw.split(path.sep).join("/").replace(/^\/+/, "");
  if (!relPosix) return true;

  if (isFileSource) {
    return path.basename(relPosix) === path.basename(sourceRoot);
  }

  // Changes to .gardenignore always trigger a rescan
  if (path.basename(relPosix) === GARDENIGNORE_FILENAME) {
    return true;
  }

  const matcher = createGardenIgnoreMatcher(sourceRoot, { workspaceRoot });
  if (matcher.isIgnored(relPosix, false) || matcher.isIgnored(relPosix, true)) {
    return false;
  }

  // Trigger on supported extensions or on extensionless names (could be directories or renames/deletes)
  const ext = path.extname(relPosix);
  if (ext && !isSupportedLocalExtension(relPosix)) {
    return false;
  }

  return true;
}

export async function startLocalWatcher(
  options: StartLocalWatcherOptions
): Promise<LocalWatcherHandle> {
  const debounceMs = Math.max(25, options.debounceMs ?? 300);
  const allSources = await options.storage.listSources();
  const localSources = allSources.filter((s) => {
    if (s.type !== "local") return false;
    if (options.sourceIds && options.sourceIds.length > 0) {
      return options.sourceIds.includes(s.id);
    }
    return true;
  });

  if (localSources.length === 0) {
    throw new Error(
      'No active local sources found to watch. Add one first with "digital-gardener add <path>" or run "digital-gardener watch <path>".'
    );
  }

  const watchers: fs.FSWatcher[] = [];
  const timers = new Map<string, NodeJS.Timeout>();
  let closed = false;

  // Serialize all SQLite + projector sync operations so rapid file bursts never race cursorGeneration.
  let syncQueue: Promise<unknown> = Promise.resolve();

  const enqueueSyncForSource = (sourceId: string): Promise<LocalWatchSyncEvent | null> => {
    const task = syncQueue.then(async (): Promise<LocalWatchSyncEvent | null> => {
      if (closed) return null;
      const latestSource = await options.storage.getSourceById(sourceId);
      if (!latestSource || latestSource.archivedAt !== null) return null;

      try {
        const res = await refreshSingleSource({
          source: latestSource,
          storage: options.storage,
          projector: options.projector,
          logger: options.logger,
          workspaceRoot: options.workspaceRoot,
        });
        const event: LocalWatchSyncEvent = {
          sourceId: latestSource.id,
          sourceName: latestSource.name,
          newItems: res.harvest.newItems,
          newRevisions: res.harvest.newRevisions,
          deletedClippings: res.harvest.deletedClippings,
          projected: res.projection.applied,
        };
        if (event.newRevisions > 0 || event.deletedClippings > 0 || event.projected > 0) {
          options.logger.info(
            `[watch] Synced ${event.sourceName}: ${event.newRevisions} updated revision(s), ${event.deletedClippings} removed, ${event.projected} file op(s) projected.`
          );
          options.onSync?.(event);
        }
        return event;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        options.logger.warn(`[watch] Sync failed for ${latestSource.name}: ${error.message}`);
        options.onError?.(error, latestSource);
        return null;
      }
    });

    syncQueue = task.catch(() => undefined);
    return task;
  };

  const scheduleSourceSync = (sourceId: string): void => {
    if (closed) return;
    const existing = timers.get(sourceId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      timers.delete(sourceId);
      void enqueueSyncForSource(sourceId);
    }, debounceMs);
    timers.set(sourceId, timer);
  };

  for (const source of localSources) {
    const targetPath = String(source.config.path ?? "");
    if (!targetPath || !fs.existsSync(targetPath)) {
      options.logger.warn(`[watch] Skipping missing local path for source ${source.name}: ${targetPath}`);
      continue;
    }

    const canonicalRoot = fs.realpathSync(targetPath);
    const stat = fs.statSync(canonicalRoot);
    const isFileSource = stat.isFile();
    const watchTarget = isFileSource ? path.dirname(canonicalRoot) : canonicalRoot;

    const handleFsEvent = (_eventType: string, filename: string | Buffer | null): void => {
      if (closed) return;
      if (!shouldTriggerForEvent(canonicalRoot, isFileSource, filename, options.workspaceRoot)) {
        return;
      }
      scheduleSourceSync(source.id);
    };

    try {
      const watcher = fs.watch(watchTarget, { recursive: !isFileSource }, handleFsEvent);
      watcher.on("error", (err) => {
        options.logger.warn(`[watch] Watcher error on ${canonicalRoot}: ${err.message}`);
      });
      watchers.push(watcher);
    } catch {
      // Fallback for platforms without native recursive fs.watch
      const dirs = isFileSource
        ? [watchTarget]
        : collectSubdirectories(canonicalRoot, options.workspaceRoot);
      for (const dir of dirs) {
        try {
          const w = fs.watch(dir, { recursive: false }, (ev, fname) => {
            const rel = fname
              ? path.relative(canonicalRoot, path.join(dir, String(fname)))
              : null;
            handleFsEvent(ev, rel);
          });
          w.on("error", (err) => {
            options.logger.warn(`[watch] Watcher error on ${dir}: ${err.message}`);
          });
          watchers.push(w);
        } catch {
          // ignore unwatched directory
        }
      }
    }

    options.logger.info(`[watch] Watching ${canonicalRoot} (${source.visibility})`);
  }

  return {
    watchedSources: localSources,
    async syncNow(): Promise<LocalWatchSyncEvent[]> {
      const results: LocalWatchSyncEvent[] = [];
      for (const source of localSources) {
        const ev = await enqueueSyncForSource(source.id);
        if (ev) results.push(ev);
      }
      return results;
    },
    async stop(): Promise<void> {
      closed = true;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // ignore close errors
        }
      }
      watchers.length = 0;
      await syncQueue;
    },
  };
}

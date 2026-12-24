import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "../cli/logger.js";
import { safeFetch, type SafeFetch } from "../core/safeFetch.js";
import type { SourceRecord, SourceType, Visibility } from "../core/types.js";
import type { CommitHarvestResult, GardenStorage } from "../storage/GardenStorage.js";
import type { MarkdownProjector, ProjectionSummary } from "../storage/MarkdownProjector.js";
import { parseGitHubOwnerRepo } from "./GitHubRepoSource.js";
import { assertLocalTargetSafe } from "./LocalFileSource.js";
import { defaultSourceRegistry, type SourceRegistry } from "./registry.js";

export interface ParsedTarget {
  type: SourceType;
  canonicalKey: string;
  name: string;
  config: Record<string, unknown>;
  defaultVisibility?: Visibility;
}

function expandHomePath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function looksLikeLocalPath(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("local:") || lower.startsWith("file:")) {
    return true;
  }
  if (
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~/") ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed === "~" ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return true;
  }
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return false;
  }
  return fs.existsSync(path.resolve(trimmed));
}

export function parseAddTarget(
  rawTarget: string,
  options: { cwd?: string; workspaceRoot?: string } = {}
): ParsedTarget {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    throw new Error("Source target cannot be empty.");
  }

  if (trimmed.toLowerCase().startsWith("github:")) {
    const { owner, repo } = parseGitHubOwnerRepo(trimmed);
    const canonical = `github:${owner.toLowerCase()}/${repo.toLowerCase()}`;
    return {
      type: "github",
      canonicalKey: canonical,
      name: `${owner}/${repo}`,
      config: { owner, repo },
      defaultVisibility: "public",
    };
  }

  if (trimmed.toLowerCase().startsWith("rss:")) {
    const urlStr = trimmed.slice(4).trim();
    const normalized = new URL(urlStr).toString();
    return {
      type: "rss",
      canonicalKey: `rss:${normalized}`,
      name: normalized,
      config: { url: normalized },
      defaultVisibility: "public",
    };
  }

  if (looksLikeLocalPath(trimmed)) {
    let rawPath = trimmed;
    if (rawPath.toLowerCase().startsWith("local:")) {
      rawPath = rawPath.slice(6).trim();
    } else if (rawPath.toLowerCase().startsWith("file://")) {
      rawPath = new URL(rawPath).pathname;
    } else if (rawPath.toLowerCase().startsWith("file:")) {
      rawPath = rawPath.slice(5).trim();
    }
    const expanded = expandHomePath(rawPath);
    const resolved = path.resolve(options.cwd ?? process.cwd(), expanded);
    const canonicalPath = assertLocalTargetSafe(resolved, options.workspaceRoot);
    return {
      type: "local",
      canonicalKey: `local:${canonicalPath}`,
      name: path.basename(canonicalPath) || canonicalPath,
      config: { path: canonicalPath },
      defaultVisibility: "private",
    };
  }

  const parsedUrl = new URL(trimmed);
  const normalized = parsedUrl.toString();
  return {
    type: "url",
    canonicalKey: normalized,
    name: normalized,
    config: { url: normalized },
    defaultVisibility: "public",
  };
}

export async function addAndHarvestSource(options: {
  rawTarget: string;
  storage: GardenStorage;
  projector: MarkdownProjector;
  logger: Logger;
  http?: SafeFetch;
  allowHttp?: boolean;
  workspaceRoot?: string;
  cwd?: string;
  visibility?: Visibility;
  registry?: SourceRegistry;
}): Promise<{
  source: SourceRecord;
  harvest: CommitHarvestResult;
  projection: ProjectionSummary;
  hintedFeedUrls: string[];
}> {
  const http = options.http ?? safeFetch;
  const registry = options.registry ?? defaultSourceRegistry;
  const parsed = parseAddTarget(options.rawTarget, {
    cwd: options.cwd,
    workspaceRoot: options.workspaceRoot,
  });

  // Check if source already exists so incremental cursor & visibility are honored on re-add
  const existingSources = await options.storage.listSources({ includeArchived: true });
  const existing = existingSources.find((s) => s.canonicalKey === parsed.canonicalKey) ?? null;

  const requestedVisibility: Visibility =
    options.visibility ?? existing?.visibility ?? parsed.defaultVisibility ?? "public";

  // Fetch first so XML RSS auto-detection and GitHub repo visibility are accurate before persisting.
  const adapter = registry.require(parsed.type);
  const fetchResult = await adapter.fetch({
    params: parsed.config,
    cursor: existing?.cursor ?? null,
    http,
    allowHttp: options.allowHttp,
    logger: options.logger,
    workspaceRoot: options.workspaceRoot,
    visibility: requestedVisibility,
  });

  const finalType: SourceType = fetchResult.detectedType ?? parsed.type;
  const canonicalKey =
    finalType === "rss" && !parsed.canonicalKey.startsWith("rss:")
      ? `rss:${parsed.canonicalKey}`
      : parsed.canonicalKey;

  const effectiveVisibility: Visibility =
    fetchResult.visibility === "private" || requestedVisibility === "private"
      ? "private"
      : "public";

  const source = await options.storage.upsertSource({
    type: finalType,
    canonicalKey,
    visibility: effectiveVisibility,
    name: fetchResult.detectedName ?? parsed.name,
    config: parsed.config,
  });

  const harvest = await options.storage.commitHarvestBatch(
    source.id,
    source.cursorGeneration,
    fetchResult.items,
    fetchResult.nextCursor,
    {
      visibility: effectiveVisibility,
      deletedExternalIds: fetchResult.deletedExternalIds,
    }
  );

  const projection = await options.projector.reconcilePending();

  return {
    source,
    harvest,
    projection,
    hintedFeedUrls: fetchResult.hintedFeedUrls ?? [],
  };
}

export async function refreshSingleSource(options: {
  source: SourceRecord;
  storage: GardenStorage;
  projector: MarkdownProjector;
  logger: Logger;
  http?: SafeFetch;
  allowHttp?: boolean;
  workspaceRoot?: string;
  registry?: SourceRegistry;
}): Promise<{
  harvest: CommitHarvestResult;
  projection: ProjectionSummary;
}> {
  const http = options.http ?? safeFetch;
  const registry = options.registry ?? defaultSourceRegistry;
  const adapter = registry.require(options.source.type);

  const fetchResult = await adapter.fetch({
    params: options.source.config,
    cursor: options.source.cursor,
    http,
    allowHttp: options.allowHttp,
    logger: options.logger,
    workspaceRoot: options.workspaceRoot,
    visibility: options.source.visibility,
  });

  const harvest = await options.storage.commitHarvestBatch(
    options.source.id,
    options.source.cursorGeneration,
    fetchResult.items,
    fetchResult.nextCursor,
    {
      visibility: fetchResult.visibility ?? options.source.visibility,
      deletedExternalIds: fetchResult.deletedExternalIds,
    }
  );

  const projection = await options.projector.reconcilePending();
  return { harvest, projection };
}

export async function refreshActiveSources(options: {
  storage: GardenStorage;
  projector: MarkdownProjector;
  logger: Logger;
  http?: SafeFetch;
  allowHttp?: boolean;
  workspaceRoot?: string;
  sourceTypes?: SourceType[];
  registry?: SourceRegistry;
}): Promise<{
  refreshedSources: number;
  totalNewRevisions: number;
  totalDeletedClippings: number;
  projection: ProjectionSummary;
}> {
  const http = options.http ?? safeFetch;
  const registry = options.registry ?? defaultSourceRegistry;
  const sources = await options.storage.listSources();
  let refreshedSources = 0;
  let totalNewRevisions = 0;
  let totalDeletedClippings = 0;

  for (const source of sources) {
    // Legacy SQLite snapshots are refreshed only through an explicit import-legacy command.
    if (source.type === "legacy") continue;
    if (options.sourceTypes && !options.sourceTypes.includes(source.type)) continue;

    const adapter = registry.require(source.type);
    const fetchResult = await adapter.fetch({
      params: source.config,
      cursor: source.cursor,
      http,
      allowHttp: options.allowHttp,
      logger: options.logger,
      workspaceRoot: options.workspaceRoot,
      visibility: source.visibility,
    });

    const harvest = await options.storage.commitHarvestBatch(
      source.id,
      source.cursorGeneration,
      fetchResult.items,
      fetchResult.nextCursor,
      {
        visibility: fetchResult.visibility ?? source.visibility,
        deletedExternalIds: fetchResult.deletedExternalIds,
      }
    );

    refreshedSources += 1;
    totalNewRevisions += harvest.newRevisions;
    totalDeletedClippings += harvest.deletedClippings;
  }

  const projection = await options.projector.reconcilePending();
  return { refreshedSources, totalNewRevisions, totalDeletedClippings, projection };
}

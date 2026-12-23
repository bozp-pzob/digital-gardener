import type { Logger } from "../cli/logger.js";
import { safeFetch, type SafeFetch } from "../core/safeFetch.js";
import type { SourceRecord, SourceType } from "../core/types.js";
import type { CommitHarvestResult, GardenStorage } from "../storage/GardenStorage.js";
import type { MarkdownProjector, ProjectionSummary } from "../storage/MarkdownProjector.js";
import { GitHubRepoSource, parseGitHubOwnerRepo } from "./GitHubRepoSource.js";
import { RssSource } from "./RssSource.js";
import { WebUrlSource } from "./WebUrlSource.js";

export interface ParsedTarget {
  type: SourceType;
  canonicalKey: string;
  name: string;
  config: Record<string, unknown>;
}

export function parseAddTarget(rawTarget: string): ParsedTarget {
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
    };
  }

  const parsedUrl = new URL(trimmed);
  const normalized = parsedUrl.toString();
  return {
    type: "url",
    canonicalKey: normalized,
    name: normalized,
    config: { url: normalized },
  };
}

export async function addAndHarvestSource(options: {
  rawTarget: string;
  storage: GardenStorage;
  projector: MarkdownProjector;
  logger: Logger;
  http?: SafeFetch;
  allowHttp?: boolean;
}): Promise<{
  source: SourceRecord;
  harvest: CommitHarvestResult;
  projection: ProjectionSummary;
  hintedFeedUrls: string[];
}> {
  const http = options.http ?? safeFetch;
  const parsed = parseAddTarget(options.rawTarget);

  // Fetch first so XML RSS auto-detection and GitHub repo visibility are accurate before persisting.
  const fetchResult = await fetchForTarget(parsed, null, http, options.allowHttp, options.logger);

  const finalType: SourceType = fetchResult.detectedType ?? parsed.type;
  const canonicalKey =
    finalType === "rss" && !parsed.canonicalKey.startsWith("rss:")
      ? `rss:${parsed.canonicalKey}`
      : parsed.canonicalKey;

  const source = await options.storage.upsertSource({
    type: finalType,
    canonicalKey,
    visibility: fetchResult.visibility ?? "public",
    name: fetchResult.detectedName ?? parsed.name,
    config: parsed.config,
  });

  const harvest = await options.storage.commitHarvestBatch(
    source.id,
    source.cursorGeneration,
    fetchResult.items,
    fetchResult.nextCursor,
    { visibility: fetchResult.visibility }
  );

  const projection = await options.projector.reconcilePending();

  return {
    source,
    harvest,
    projection,
    hintedFeedUrls: fetchResult.hintedFeedUrls ?? [],
  };
}

export async function refreshActiveSources(options: {
  storage: GardenStorage;
  projector: MarkdownProjector;
  logger: Logger;
  http?: SafeFetch;
  allowHttp?: boolean;
}): Promise<{
  refreshedSources: number;
  totalNewRevisions: number;
  projection: ProjectionSummary;
}> {
  const http = options.http ?? safeFetch;
  const sources = await options.storage.listSources();
  let refreshedSources = 0;
  let totalNewRevisions = 0;

  for (const source of sources) {
    // Local snapshots are refreshed only through an explicit import.
    if (source.type === "legacy") continue;
    const parsed: ParsedTarget = {
      type: source.type,
      canonicalKey: source.canonicalKey,
      name: source.name,
      config: source.config,
    };

    const fetchResult = await fetchForTarget(
      parsed,
      source.cursor,
      http,
      options.allowHttp,
      options.logger
    );

    const harvest = await options.storage.commitHarvestBatch(
      source.id,
      source.cursorGeneration,
      fetchResult.items,
      fetchResult.nextCursor,
      { visibility: fetchResult.visibility }
    );

    refreshedSources += 1;
    totalNewRevisions += harvest.newRevisions;
  }

  const projection = await options.projector.reconcilePending();
  return { refreshedSources, totalNewRevisions, projection };
}

async function fetchForTarget(
  target: ParsedTarget,
  cursor: string | null,
  http: SafeFetch,
  allowHttp: boolean | undefined,
  logger: Logger
) {
  if (target.type === "rss") {
    return RssSource.fetch({
      params: { url: String(target.config.url) },
      cursor,
      http,
      allowHttp,
      logger,
    });
  }
  if (target.type === "github") {
    return GitHubRepoSource.fetch({
      params: {
        owner: String(target.config.owner),
        repo: String(target.config.repo),
      },
      cursor,
      http,
      allowHttp,
      logger,
    });
  }
  return WebUrlSource.fetch({
    params: { url: String(target.config.url) },
    cursor,
    http,
    allowHttp,
    logger,
  });
}

import { getGitHubTokenForApi, PROVIDER_FIXED_ORIGINS } from "../core/secrets.js";
import { sanitizeHttpUrl, sanitizeSingleLineText } from "../core/sanitizer.js";
import type { HarvestedItem, Visibility } from "../core/types.js";
import type { SourceAdapter, SourceFetchResult } from "./types.js";

export interface GitHubRepoSourceParams {
  owner: string;
  repo: string;
  maxReleases?: number;
}

const GITHUB_SEGMENT_REGEX = /^[A-Za-z0-9._-]+$/;
const DEFAULT_MAX_RELEASES = 10;

export function parseGitHubOwnerRepo(spec: string): { owner: string; repo: string } {
  const cleaned = spec.replace(/^github:/i, "").trim();
  const parts = cleaned.split("/");
  if (parts.length !== 2) {
    throw new Error(`Invalid GitHub target "${spec}". Expected github:owner/repo.`);
  }
  const [owner, repo] = parts as [string, string];
  if (
    !GITHUB_SEGMENT_REGEX.test(owner) ||
    !GITHUB_SEGMENT_REGEX.test(repo) ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".."
  ) {
    throw new Error(`Invalid GitHub owner/repo segment in "${spec}".`);
  }
  return { owner, repo };
}

function buildRateLimitMessage(headers: Headers, repoSpec: string): string {
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = headers.get("x-ratelimit-reset");
  const resetIso =
    reset && !Number.isNaN(Number(reset))
      ? new Date(Number(reset) * 1000).toISOString()
      : "unknown";
  return `GitHub API returned 403 for ${repoSpec} (remaining: ${remaining ?? "unknown"}, reset: ${resetIso}). Set DIGITAL_GARDENER_GITHUB_TOKEN for a higher rate limit.`;
}

export const GitHubRepoSource: SourceAdapter<GitHubRepoSourceParams> = {
  type: "github",
  async fetch({ params, cursor, http }): Promise<SourceFetchResult> {
    const { owner, repo } = parseGitHubOwnerRepo(`${params.owner}/${params.repo}`);
    const encOwner = encodeURIComponent(owner);
    const encRepo = encodeURIComponent(repo);
    const apiBase = PROVIDER_FIXED_ORIGINS.github;
    const token = getGitHubTokenForApi();
    const maxReleases = params.maxReleases ?? DEFAULT_MAX_RELEASES;

    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
    };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }

    const fetchOptions = {
      maxBytes: 1 * 1024 * 1024,
      headers,
      allowedOriginForAuth: apiBase,
    };

    // 1. Fetch repository metadata (detects visibility: private vs public)
    const repoResp = await http(`${apiBase}/repos/${encOwner}/${encRepo}`, fetchOptions);
    if (repoResp.status === 403) {
      throw new Error(buildRateLimitMessage(repoResp.headers, `${owner}/${repo}`));
    }
    if (repoResp.status < 200 || repoResp.status >= 300) {
      throw new Error(`GitHub repo fetch failed (HTTP ${repoResp.status}) for ${owner}/${repo}`);
    }

    const repoData = JSON.parse(repoResp.bodyText) as {
      full_name?: string;
      description?: string | null;
      html_url?: string;
      private?: boolean;
      pushed_at?: string;
    };

    const visibility: Visibility = repoData.private === true || Boolean(token) ? (repoData.private === true ? "private" : "public") : "public";
    const fullName = repoData.full_name || `${owner}/${repo}`;
    const items: HarvestedItem[] = [];

    // 2. Fetch README (works unauthenticated on public repos)
    const readmeResp = await http(`${apiBase}/repos/${encOwner}/${encRepo}/readme`, fetchOptions);
    if (readmeResp.status === 403) {
      throw new Error(buildRateLimitMessage(readmeResp.headers, fullName));
    }
    if (readmeResp.status >= 200 && readmeResp.status < 300) {
      const readmeJson = JSON.parse(readmeResp.bodyText) as {
        sha?: string;
        html_url?: string;
        content?: string;
        encoding?: string;
      };
      const decodedReadme =
        readmeJson.encoding === "base64" && readmeJson.content
          ? Buffer.from(readmeJson.content.replace(/\s+/g, ""), "base64").toString("utf8")
          : "";
      const readmeText = decodedReadme.trim() || (repoData.description ?? "").trim();
      if (readmeText) {
        items.push({
          externalId: `github:${fullName}:readme`,
          url: sanitizeHttpUrl(readmeJson.html_url ?? repoData.html_url),
          title: `${fullName} README`,
          text: readmeText,
          publishedAt: repoData.pushed_at ? Math.floor(Date.parse(repoData.pushed_at) / 1000) : null,
          metadata: {
            repo: fullName,
            kind: "readme",
            sha: readmeJson.sha,
          },
        });
      }
    }

    // 3. Fetch latest N releases (capped default 10 so public repos stay well below 60 req/hr)
    const releasesResp = await http(
      `${apiBase}/repos/${encOwner}/${encRepo}/releases?per_page=${Math.min(Math.max(1, maxReleases), 30)}`,
      fetchOptions
    );
    if (releasesResp.status === 403) {
      throw new Error(buildRateLimitMessage(releasesResp.headers, fullName));
    }
    if (releasesResp.status >= 200 && releasesResp.status < 300) {
      const releases = JSON.parse(releasesResp.bodyText) as Array<{
        id?: number;
        node_id?: string;
        tag_name?: string;
        name?: string | null;
        body?: string | null;
        html_url?: string;
        published_at?: string | null;
        draft?: boolean;
      }>;

      for (const rel of releases) {
        if (rel.draft) continue;
        const tag = sanitizeSingleLineText(rel.tag_name ?? "");
        const title = sanitizeSingleLineText(rel.name || tag || "Release");
        const body = (rel.body ?? "").trim() || `Release ${title} for ${fullName}.`;
        const publishedAt = rel.published_at ? Math.floor(Date.parse(rel.published_at) / 1000) : null;

        items.push({
          externalId: `github:${fullName}:release:${rel.node_id ?? rel.id ?? tag}`,
          url: sanitizeHttpUrl(rel.html_url ?? repoData.html_url),
          title: `${fullName} ${title}`,
          text: body,
          publishedAt,
          metadata: {
            repo: fullName,
            kind: "release",
            tag,
          },
        });
      }
    }

    return {
      items,
      nextCursor: repoData.pushed_at ?? cursor,
      detectedType: "github",
      detectedName: fullName,
      visibility,
    };
  },
};

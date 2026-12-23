import Parser from "rss-parser";
import { sanitizeHttpUrl, sanitizeSingleLineText } from "../core/sanitizer.js";
import type { HarvestedItem } from "../core/types.js";
import type { SourceAdapter, SourceFetchResult } from "./types.js";

export interface RssSourceParams {
  url: string;
  maxItems?: number;
}

const DEFAULT_MAX_RSS_ITEMS = 30;

export function isXmlFeedResponse(contentType: string | null, bodyText: string): boolean {
  const ct = (contentType ?? "").toLowerCase();
  if (
    ct.includes("application/rss+xml") ||
    ct.includes("application/atom+xml") ||
    ct.includes("application/xml") ||
    ct.includes("text/xml")
  ) {
    return true;
  }
  const head = bodyText.trimStart().slice(0, 512).toLowerCase();
  return (
    head.startsWith("<?xml") &&
    (head.includes("<rss") || head.includes("<feed") || head.includes("<rdf:rdf"))
  ) || head.startsWith("<rss") || head.startsWith("<feed");
}

export async function parseRssXmlString(
  xmlText: string,
  feedUrl: string,
  maxItems = DEFAULT_MAX_RSS_ITEMS
): Promise<{ feedTitle: string; items: HarvestedItem[] }> {
  // Explicitly use parseString() ONLY — never rss-parser's parseURL() which bypasses safeFetch!
  const parser = new Parser();
  const feed = await parser.parseString(xmlText);
  const feedTitle = sanitizeSingleLineText(feed.title ?? "") || feedUrl;
  const items: HarvestedItem[] = [];

  for (const entry of (feed.items ?? []).slice(0, maxItems)) {
    const title = sanitizeSingleLineText(entry.title ?? "") || "Untitled Entry";
    const link = sanitizeHttpUrl(entry.link ?? undefined);
    const rawContent =
      entry["content:encoded"] ||
      entry.contentSnippet ||
      entry.content ||
      entry.summary ||
      title;
    const text = String(rawContent)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!text) continue;

    const externalId =
      entry.guid ||
      entry.id ||
      link ||
      `${feedUrl}#${title}:${entry.isoDate ?? entry.pubDate ?? ""}`;

    const parsedDate = entry.isoDate || entry.pubDate;
    const publishedAt =
      parsedDate && !Number.isNaN(Date.parse(parsedDate))
        ? Math.floor(Date.parse(parsedDate) / 1000)
        : null;

    items.push({
      externalId: String(externalId).slice(0, 500),
      url: link,
      title,
      text,
      publishedAt,
      metadata: {
        feedTitle,
        feedUrl,
        author: entry.creator || entry.author || undefined,
      },
    });
  }

  return { feedTitle, items };
}

export const RssSource: SourceAdapter<RssSourceParams> = {
  type: "rss",
  async fetch({ params, cursor, http, allowHttp }): Promise<SourceFetchResult> {
    const response = await http(params.url, {
      allowHttp,
      headers: {
        accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1",
      },
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`RSS fetch failed with HTTP ${response.status} for ${params.url}`);
    }

    const { feedTitle, items } = await parseRssXmlString(
      response.bodyText,
      response.url,
      params.maxItems ?? DEFAULT_MAX_RSS_ITEMS
    );

    const latestPublished = items.reduce<number | null>((acc, item) => {
      if (item.publishedAt === null) return acc;
      return acc === null ? item.publishedAt : Math.max(acc, item.publishedAt);
    }, null);

    return {
      items,
      nextCursor: latestPublished !== null ? String(latestPublished) : cursor,
      detectedType: "rss",
      detectedName: feedTitle,
      visibility: "public",
    };
  },
};

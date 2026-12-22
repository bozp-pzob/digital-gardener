import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import { sanitizeHttpUrl, sanitizeSingleLineText } from "../core/sanitizer.js";
import { isXmlFeedResponse, parseRssXmlString } from "./RssSource.js";
import type { SourceAdapter, SourceFetchResult } from "./types.js";

export interface WebUrlSourceParams {
  url: string;
}

function extractAlternateFeedHints(doc: Document, baseUrl: string): string[] {
  const hints: string[] = [];
  const links = doc.querySelectorAll('link[rel~="alternate"]');
  for (const link of links) {
    const type = (link.getAttribute("type") ?? "").toLowerCase();
    if (!type.includes("rss+xml") && !type.includes("atom+xml")) continue;
    const href = link.getAttribute("href");
    if (!href) continue;
    try {
      const resolved = new URL(href, baseUrl).toString();
      const safe = sanitizeHttpUrl(resolved);
      if (safe) hints.push(safe);
    } catch {
      // ignore invalid hint
    }
  }
  return Array.from(new Set(hints)).slice(0, 3);
}

export const WebUrlSource: SourceAdapter<WebUrlSourceParams> = {
  type: "url",
  async fetch({ params, http, allowHttp }): Promise<SourceFetchResult> {
    const response = await http(params.url, {
      allowHttp,
      headers: {
        accept: "text/html, application/xhtml+xml, application/rss+xml, application/atom+xml, text/plain;q=0.8",
      },
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} fetching ${params.url}`);
    }

    const contentType = response.headers.get("content-type");

    // Auto-detect RSS/Atom ONLY when the fetched response itself is RSS/Atom XML.
    if (isXmlFeedResponse(contentType, response.bodyText)) {
      const { feedTitle, items } = await parseRssXmlString(response.bodyText, response.url);
      return {
        items,
        nextCursor: null,
        detectedType: "rss",
        detectedName: feedTitle,
        visibility: "public",
      };
    }

    if ((contentType ?? "").toLowerCase().startsWith("text/plain")) {
      const text = response.bodyText.trim();
      const fallbackTitle = new URL(response.url).pathname.split("/").filter(Boolean).pop() || response.url;
      return {
        items: [
          {
            externalId: response.url,
            url: response.url,
            title: sanitizeSingleLineText(fallbackTitle),
            text,
            publishedAt: null,
            metadata: { contentType: "text/plain" },
          },
        ],
        nextCursor: null,
        detectedType: "url",
        detectedName: sanitizeSingleLineText(fallbackTitle),
        visibility: "public",
      };
    }

    // Instantiate JSDOM strictly inert: no runScripts, no external subresource loading.
    const dom = new JSDOM(response.bodyText, { url: response.url });
    try {
      const doc = dom.window.document;
      const hintedFeedUrls = extractAlternateFeedHints(doc, response.url);

      const reader = new Readability(doc);
      const parsed = reader.parse();
      const title =
        sanitizeSingleLineText(parsed?.title ?? doc.title ?? "") ||
        new URL(response.url).hostname;
      const textContent = (parsed?.textContent ?? doc.body?.textContent ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      if (!textContent) {
        throw new Error(`Could not extract readable text from ${response.url}`);
      }

      return {
        items: [
          {
            externalId: response.url,
            url: response.url,
            title,
            text: textContent,
            publishedAt: null,
            metadata: {
              byline: parsed?.byline ?? undefined,
              siteName: parsed?.siteName ?? undefined,
            },
          },
        ],
        nextCursor: null,
        detectedType: "url",
        detectedName: title,
        visibility: "public",
        hintedFeedUrls,
      };
    } finally {
      dom.window.close();
    }
  },
};

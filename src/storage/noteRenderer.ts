import crypto from "node:crypto";
import YAML from "yaml";
import {
  escapeMarkdownInline,
  markdownLinkDestination,
  sanitizeHttpUrl,
  sanitizeSingleLineText,
} from "../core/sanitizer.js";
import { assertValidSlug } from "../core/slug.js";
import type { NoteKind } from "../core/types.js";

export interface RenderNoteClaimInput {
  text: string;
  citations: Array<{
    quoteExcerpt: string;
    sourceUrl: string | null;
  }>;
}

export interface RenderNoteInput {
  id: string;
  slug: string;
  title: string;
  kind: NoteKind;
  version: number;
  updatedAt: number;
  tags: string[];
  claims: RenderNoteClaimInput[];
  relatedSlugs?: string[];
}

function getHostnameLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "source";
  }
}

export function renderNoteMarkdown(input: RenderNoteInput): { markdown: string; sha256: string } {
  assertValidSlug(input.slug);

  const safeTitle = sanitizeSingleLineText(input.title) || "Untitled Note";
  const escapedHeading = escapeMarkdownInline(safeTitle);
  const safeTags = Array.from(
    new Set(
      input.tags
        .map((tag) => sanitizeSingleLineText(tag).toLowerCase())
        .filter((tag) => tag.length > 0)
    )
  ).slice(0, 20);

  const sourceUrls = Array.from(
    new Set(
      input.claims
        .flatMap((c) => c.citations.map((cit) => sanitizeHttpUrl(cit.sourceUrl)))
        .filter((u): u is string => u !== null)
        .map(markdownLinkDestination)
    )
  );

  const frontmatterObj = {
    id: input.id,
    title: safeTitle,
    kind: input.kind,
    version: input.version,
    updated: new Date(input.updatedAt * 1000).toISOString(),
    tags: safeTags,
    sources: sourceUrls,
  };

  const frontmatterYaml = YAML.stringify(frontmatterObj, {
    lineWidth: 0,
  }).trimEnd();

  const lines: string[] = [
    "---",
    frontmatterYaml,
    "---",
    "",
    `# ${escapedHeading}`,
    "",
    input.kind === "clipping" ? "## Excerpt" : "## Key Points",
    "",
  ];

  for (const claim of input.claims) {
    const escapedClaim = escapeMarkdownInline(claim.text);
    if (!escapedClaim) continue;
    lines.push(`- ${escapedClaim}`);
    for (const cit of claim.citations) {
      const escapedQuote = escapeMarkdownInline(cit.quoteExcerpt);
      const safeUrl = sanitizeHttpUrl(cit.sourceUrl);
      if (escapedQuote && safeUrl) {
        const label = escapeMarkdownInline(getHostnameLabel(safeUrl));
        const encodedDest = markdownLinkDestination(safeUrl);
        lines.push(`  > "${escapedQuote}" — [${label}](<${encodedDest}>)`);
      } else if (escapedQuote) {
        lines.push(`  > "${escapedQuote}"`);
      }
    }
  }

  const validRelated = (input.relatedSlugs ?? []).filter((s) => {
    try {
      assertValidSlug(s);
      return s !== input.slug;
    } catch {
      return false;
    }
  });

  if (validRelated.length > 0) {
    lines.push("", "## Related", "");
    for (const rel of Array.from(new Set(validRelated)).sort()) {
      lines.push(`- [[${rel}]]`);
    }
  }

  const markdown = `${lines.join("\n")}\n`;
  const sha256 = crypto.createHash("sha256").update(markdown, "utf8").digest("hex");
  return { markdown, sha256 };
}

export function sha256Text(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

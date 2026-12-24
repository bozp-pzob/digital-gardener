import path from "node:path";
import { extractText, getDocumentProxy, getMeta } from "unpdf";
import YAML from "yaml";
import { sanitizeSingleLineText } from "../core/sanitizer.js";

export const SUPPORTED_LOCAL_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".csv",
  ".pdf",
]);

export interface ExtractedLocalDocument {
  title: string;
  text: string;
  tags: string[];
  format: "markdown" | "text" | "json" | "csv" | "pdf";
  metadata: Record<string, unknown>;
}

export function isSupportedLocalExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_LOCAL_EXTENSIONS.has(ext);
}

function titleFromFilename(filePath: string): string {
  const stem = path.basename(filePath, path.extname(filePath));
  const cleaned = stem.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return sanitizeSingleLineText(cleaned) || path.basename(filePath);
}

function containsBinaryBytes(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function parseFrontmatter(raw: string): { frontmatter: Record<string, unknown> | null; body: string } {
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { frontmatter: null, body: normalized };
  }
  const endIdx = normalized.indexOf("\n---", 3);
  if (endIdx === -1) {
    return { frontmatter: null, body: normalized };
  }
  const afterFence = endIdx + 4;
  if (afterFence < normalized.length && normalized[afterFence] !== "\n") {
    return { frontmatter: null, body: normalized };
  }
  const yamlBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(afterFence).replace(/^\n+/, "");
  try {
    const parsed = YAML.parse(yamlBlock);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body };
    }
  } catch {
    // Malformed frontmatter: fall back to raw markdown body
  }
  return { frontmatter: null, body: normalized };
}

function normalizeTag(raw: string): string | null {
  const cleaned = sanitizeSingleLineText(raw)
    .replace(/^#+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : null;
}

function extractInlineObsidianTags(body: string): string[] {
  // Remove fenced code blocks and inline code spans before scanning for #tags
  const withoutCode = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`]*`/g, " ");
  const tags: string[] = [];
  const regex = /(?:^|[\s(])#([A-Za-z][A-Za-z0-9/_-]{0,47})\b/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(withoutCode)) !== null) {
    const t = normalizeTag(match[1] ?? "");
    if (t) tags.push(t);
  }
  return tags;
}

function extractObsidianWikiLinks(body: string): string[] {
  const links: string[] = [];
  const regex = /!?\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    const target = sanitizeSingleLineText(match[1] ?? "");
    if (target) links.push(target);
  }
  return Array.from(new Set(links)).slice(0, 20);
}

function normalizeObsidianMarkdown(body: string): string {
  return body
    // Convert Obsidian embeds ![[Target|Alias]] or ![[Target]] into readable references
    .replace(/!\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/!\[\[([^\]]+)\]\]/g, "$1")
    // Convert Obsidian wikilinks [[Target|Alias]] -> Alias, [[Target#Heading]] -> Target
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]#]+)(?:#[^\]]+)?\]\]/g, "$1")
    // Strip Obsidian comments %% ... %%
    .replace(/%%[\s\S]*?%%/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractMarkdownDocument(
  filePath: string,
  rawText: string,
  options: { isObsidianVault?: boolean } = {}
): ExtractedLocalDocument {
  const { frontmatter, body } = parseFrontmatter(rawText);

  const fmTitle =
    frontmatter && typeof frontmatter.title === "string" && frontmatter.title.trim()
      ? sanitizeSingleLineText(frontmatter.title)
      : null;

  const h1Match = body.match(/^#\s+(.+)$/m);
  const h1Title = h1Match?.[1] ? sanitizeSingleLineText(h1Match[1].replace(/#+\s*$/, "")) : null;
  const title = fmTitle || h1Title || titleFromFilename(filePath);

  const tags: string[] = [];
  if (frontmatter) {
    const rawTags = frontmatter.tags ?? frontmatter.tag;
    if (Array.isArray(rawTags)) {
      for (const item of rawTags) {
        if (typeof item === "string") {
          const t = normalizeTag(item);
          if (t) tags.push(t);
        }
      }
    } else if (typeof rawTags === "string") {
      for (const part of rawTags.split(/[\s,]+/)) {
        const t = normalizeTag(part);
        if (t) tags.push(t);
      }
    }
  }
  tags.push(...extractInlineObsidianTags(body));

  const uniqueTags = Array.from(new Set(tags)).slice(0, 20);
  const obsidianLinks = extractObsidianWikiLinks(body);
  const aliases =
    frontmatter && Array.isArray(frontmatter.aliases)
      ? frontmatter.aliases
          .filter((a): a is string => typeof a === "string")
          .map(sanitizeSingleLineText)
          .filter(Boolean)
          .slice(0, 10)
      : frontmatter && typeof frontmatter.alias === "string"
        ? [sanitizeSingleLineText(frontmatter.alias)].filter(Boolean)
        : [];

  const text = normalizeObsidianMarkdown(body);

  return {
    title,
    text,
    tags: uniqueTags,
    format: "markdown",
    metadata: {
      format: "markdown",
      ...(options.isObsidianVault ? { obsidianVault: true } : {}),
      ...(uniqueTags.length > 0 ? { tags: uniqueTags } : {}),
      ...(obsidianLinks.length > 0 ? { wikilinks: obsidianLinks } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
    },
  };
}

function flattenJsonToLines(value: unknown, prefix: string, out: string[], maxLines: number): void {
  if (out.length >= maxLines) return;
  if (value === null || value === undefined) {
    if (prefix) out.push(`${prefix}: null`);
    return;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const rendered = String(value).replace(/\s+/g, " ").trim();
    if (rendered) {
      out.push(prefix ? `${prefix}: ${rendered}` : rendered);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return;
    const allPrimitive = value.every(
      (v) => v === null || ["string", "number", "boolean"].includes(typeof v)
    );
    if (allPrimitive) {
      out.push(
        `${prefix ? `${prefix}: ` : ""}${value
          .map((v) => String(v))
          .slice(0, 50)
          .join(", ")}`
      );
      return;
    }
    for (let i = 0; i < value.length && out.length < maxLines; i += 1) {
      const nextPrefix = prefix ? `${prefix}[${i}]` : `[${i}]`;
      flattenJsonToLines(value[i], nextPrefix, out, maxLines);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (out.length >= maxLines) break;
      const nextPrefix = prefix ? `${prefix}.${k}` : k;
      flattenJsonToLines(v, nextPrefix, out, maxLines);
    }
  }
}

export function extractJsonDocument(filePath: string, rawText: string): ExtractedLocalDocument {
  const fallbackTitle = titleFromFilename(filePath);
  try {
    const parsed = JSON.parse(rawText) as unknown;
    let title = fallbackTitle;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.title === "string" && rec.title.trim()) {
        title = sanitizeSingleLineText(rec.title);
      } else if (typeof rec.name === "string" && rec.name.trim()) {
        title = sanitizeSingleLineText(rec.name);
      }
    }
    const lines: string[] = [];
    flattenJsonToLines(parsed, "", lines, 500);
    const text = lines.join("\n").trim() || rawText.trim();
    return {
      title,
      text,
      tags: ["json"],
      format: "json",
      metadata: {
        format: "json",
        topLevelType: Array.isArray(parsed) ? "array" : typeof parsed,
      },
    };
  } catch {
    return {
      title: fallbackTitle,
      text: rawText.trim(),
      tags: ["json"],
      format: "json",
      metadata: { format: "json", parseFallback: true },
    };
  }
}

export function parseCsvRows(input: string, maxRows = 500): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") {
        i += 1;
      }
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
        if (rows.length >= maxRows) return rows;
      }
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

export function extractCsvDocument(filePath: string, rawText: string): ExtractedLocalDocument {
  const rows = parseCsvRows(rawText, 500);
  const title = titleFromFilename(filePath);
  if (rows.length === 0) {
    return {
      title,
      text: "",
      tags: ["csv"],
      format: "csv",
      metadata: { format: "csv", rowCount: 0 },
    };
  }

  const headers = rows[0]!;
  const lines: string[] = [`Columns: ${headers.join(", ")}`];
  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i]!;
    const pairs = headers
      .map((header, idx) => {
        const val = r[idx] ?? "";
        return val ? `${header || `col${idx + 1}`}: ${val}` : null;
      })
      .filter((p): p is string => p !== null);
    if (pairs.length > 0) {
      lines.push(`Row ${i}: ${pairs.join(" | ")}`);
    }
  }

  return {
    title,
    text: lines.join("\n").trim(),
    tags: ["csv"],
    format: "csv",
    metadata: {
      format: "csv",
      columns: headers.slice(0, 20),
      rowCount: Math.max(0, rows.length - 1),
    },
  };
}

export async function extractPdfDocument(
  filePath: string,
  buffer: Buffer
): Promise<ExtractedLocalDocument> {
  const fallbackTitle = titleFromFilename(filePath);
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  try {
    const [{ totalPages, text }, meta] = await Promise.all([
      extractText(pdf, { mergePages: true }),
      getMeta(pdf).catch(() => null),
    ]);
    const pdfTitle =
      meta?.info?.Title && typeof meta.info.Title === "string" && meta.info.Title.trim()
        ? sanitizeSingleLineText(meta.info.Title)
        : null;
    const normalizedText = text
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    return {
      title: pdfTitle || fallbackTitle,
      text: normalizedText,
      tags: ["pdf"],
      format: "pdf",
      metadata: {
        format: "pdf",
        pages: totalPages,
        ...(meta?.info?.Author ? { author: sanitizeSingleLineText(String(meta.info.Author)) } : {}),
      },
    };
  } finally {
    const closable = pdf as unknown as {
      destroy?: () => Promise<void> | void;
      cleanup?: () => Promise<void> | void;
    };
    if (typeof closable.destroy === "function") {
      await Promise.resolve(closable.destroy()).catch(() => undefined);
    } else if (typeof closable.cleanup === "function") {
      await Promise.resolve(closable.cleanup()).catch(() => undefined);
    }
  }
}

export async function extractLocalFile(
  filePath: string,
  buffer: Buffer,
  options: { isObsidianVault?: boolean } = {}
): Promise<ExtractedLocalDocument | null> {
  const ext = path.extname(filePath).toLowerCase();
  if (!SUPPORTED_LOCAL_EXTENSIONS.has(ext)) {
    return null;
  }

  if (ext === ".pdf") {
    return extractPdfDocument(filePath, buffer);
  }

  if (containsBinaryBytes(buffer)) {
    return null;
  }

  const rawText = buffer.toString("utf8");
  if (!rawText.trim()) {
    return null;
  }

  switch (ext) {
    case ".md":
    case ".markdown":
      return extractMarkdownDocument(filePath, rawText, options);
    case ".txt":
      return {
        title: titleFromFilename(filePath),
        text: rawText.replace(/\r\n?/g, "\n").trim(),
        tags: ["text"],
        format: "text",
        metadata: { format: "text" },
      };
    case ".json":
      return extractJsonDocument(filePath, rawText);
    case ".csv":
      return extractCsvDocument(filePath, rawText);
    default:
      return null;
  }
}

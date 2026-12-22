import { stripInvisibleUnicode } from "../core/sanitizer.js";

const MAX_QUERY_CHARS = 256;
const MAX_TERMS = 16;

/**
 * Safely converts arbitrary user or MCP agent search strings into an FTS5 MATCH expression.
 * Splits on whitespace, caps terms and length, and wraps every term in double quotes
 * (doubling embedded quotes) so FTS5 operators (NEAR, OR, column filters, prefix `*`)
 * and malformed syntax can never execute or throw.
 */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const cleaned = stripInvisibleUnicode(rawQuery).slice(0, MAX_QUERY_CHARS).trim();
  if (!cleaned) {
    return null;
  }

  const terms = cleaned
    .split(/\s+/)
    .map((term) => term.replace(/^[^\p{L}\p{N}_-]+|[^\p{L}\p{N}_-]+$/gu, ""))
    .filter((term) => term.length > 0)
    .slice(0, MAX_TERMS);

  if (terms.length === 0) {
    return null;
  }

  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" ");
}

export function clampSearchLimit(limit: number | undefined, defaultLimit = 10): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return defaultLimit;
  }
  return Math.max(1, Math.min(50, Math.floor(limit)));
}

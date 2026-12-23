import crypto from "node:crypto";

export interface SecretFinding {
  rule: string;
  matchHash: string;
  preview: string;
}

interface SecretRule {
  name: string;
  regex: RegExp;
  replacement: string;
}

const SECRET_RULES: SecretRule[] = [
  {
    name: "private_key_block",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "openai_key",
    regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:OPENAI_KEY]",
  },
  {
    name: "anthropic_key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:ANTHROPIC_KEY]",
  },
  {
    name: "github_token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
    replacement: "[REDACTED:GITHUB_TOKEN]",
  },
  {
    name: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:AWS_KEY]",
  },
  {
    name: "slack_token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED:SLACK_TOKEN]",
  },
  {
    name: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED:JWT]",
  },
  {
    name: "bearer_header",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/g,
    replacement: "Bearer [REDACTED:TOKEN]",
  },
  {
    name: "signed_url_query",
    regex: /([?&](?:X-Amz-Signature|X-Amz-Security-Token|sig|token|api_key|apikey|access_token)=)[^&\s"'<>]+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    name: "discord_cdn_signed_query",
    regex: /(https?:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/[^\s"'<>?]+)\?[^\s"'<>]*\b(?:ex|is|hm)=[^\s"'<>]*/gi,
    replacement: "$1",
  },
];

// Invisible Unicode controls: tag chars (U+E0000-E007F), variation selectors supplement (U+E0100-E01EF),
// variation selectors (U+FE00-FE0F), bidi overrides/isolates, zero-width & invisible formatters, C0/C1 controls (except \n, \r, \t)
const INVISIBLE_UNICODE_REGEX =
  /(?:[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F])|(?:\uDB40[\uDC00-\uDC7F\uDD00-\uDDEF])/g;

export function stripInvisibleUnicode(text: string): string {
  return text.replace(INVISIBLE_UNICODE_REGEX, "");
}

export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.regex.exec(text)) !== null) {
      const value = match[0];
      const matchHash = crypto.createHash("sha256").update(value).digest("hex");
      const preview =
        value.length > 16 ? `${value.slice(0, 6)}...${value.slice(-4)}` : "[short-match]";
      findings.push({ rule: rule.name, matchHash, preview });
    }
  }
  return findings;
}

export function redactSecrets(text: string): { sanitized: string; findings: SecretFinding[] } {
  const cleaned = stripInvisibleUnicode(text);
  const findings = scanSecrets(cleaned);
  let sanitized = cleaned;
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    sanitized = sanitized.replace(rule.regex, rule.replacement);
  }
  return { sanitized, findings };
}

export function sanitizeHarvestedText(text: string): string {
  const { sanitized } = redactSecrets(text);
  return sanitized.replace(/\r\n?/g, "\n").trim();
}

export function sanitizeSingleLineText(text: string): string {
  const { sanitized } = redactSecrets(text);
  return sanitized.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/**
 * Escapes untrusted text for safe inline rendering inside Obsidian/CommonMark Markdown.
 * - Collapses newlines to single spaces so untrusted text cannot start new Markdown blocks.
 * - Escapes `\` first so subsequent escapes cannot be bypassed (e.g. `\\<`).
 * - Escapes `<`, `>`, `[`, `]`, backticks (blocks Dataview inline `$= ...` and fenced JS),
 *   tilde fences `~~~`, `%` (blocks Obsidian `%%` comment hiding), and `::` (blocks fake Dataview fields).
 */
export function escapeMarkdownInline(text: string): string {
  const singleLine = sanitizeSingleLineText(text);
  return singleLine
    .replace(/\\/g, "\\\\")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/`/g, "\\`")
    .replace(/%/g, "\\%")
    .replace(/::/g, ":\\:")
    .replace(/~{3,}/g, (run) => run.replace(/~/g, "\\~"));
}

/**
 * Encodes an already-validated http/https URL so it cannot break out of a Markdown `[label](<dest>)` link
 * or inject remote images, wikilinks, or Dataview inline JS via parentheses, brackets, or backticks.
 */
export function markdownLinkDestination(safeHttpUrl: string): string {
  return safeHttpUrl.replace(/[()[\]<>!`*_~$\\\s|]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
  );
}

export function sanitizeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const cleaned = stripInvisibleUnicode(rawUrl.trim());
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const { sanitized } = redactSecrets(parsed.toString());
    return sanitized;
  } catch {
    return null;
  }
}

export function sanitizeMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    const safeKey = sanitizeSingleLineText(key).slice(0, 64);
    if (!safeKey) continue;
    if (typeof value === "string") {
      result[safeKey] = sanitizeSingleLineText(value).slice(0, 500);
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      result[safeKey] = value;
    } else if (Array.isArray(value)) {
      result[safeKey] = value
        .slice(0, 20)
        .filter((v): v is string | number | boolean => ["string", "number", "boolean"].includes(typeof v))
        .map((v) => (typeof v === "string" ? sanitizeSingleLineText(v).slice(0, 200) : v));
    }
  }
  return result;
}

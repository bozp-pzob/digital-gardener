export interface MatchedSpan {
  spanStart: number;
  spanEnd: number;
  matchedText: string;
}

const MIN_QUOTE_LENGTH = 10;

interface NormalizedTextWithMap {
  normalized: string;
  /** Maps each character index in `normalized` to its starting UTF-16 code-unit index in the original string. */
  indexMap: number[];
}

/**
 * Normalizes text by collapsing consecutive whitespace to single spaces and lowercasing,
 * while recording an exact UTF-16 code-unit index map back to the original string.
 */
function buildNormalizedWithMap(input: string): NormalizedTextWithMap {
  const chars: string[] = [];
  const indexMap: number[] = [];
  let inSpace = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      if (chars.length > 0 && !inSpace) {
        chars.push(" ");
        indexMap.push(i);
        inSpace = true;
      }
    } else {
      inSpace = false;
      const lower = ch.toLowerCase();
      for (let j = 0; j < lower.length; j += 1) {
        chars.push(lower[j]!);
        indexMap.push(i);
      }
    }
  }

  // Trim trailing space if present
  while (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    indexMap.pop();
  }

  return { normalized: chars.join(""), indexMap };
}

export function normalizeForSpanCompare(text: string): string {
  return buildNormalizedWithMap(text).normalized;
}

/**
 * Verifies that `quoteExcerpt` exists verbatim (modulo whitespace/case normalization)
 * inside `sourceText`, returning exact half-open UTF-16 code-unit offsets `[spanStart, spanEnd)`
 * into `sourceText`.
 */
export function matchVerifiedSpan(
  sourceText: string,
  quoteExcerpt: string,
  occurrenceIndex = 0
): MatchedSpan | null {
  if (!sourceText || !quoteExcerpt) return null;

  const trimmedSource = sourceText.trim();
  const normQuote = normalizeForSpanCompare(quoteExcerpt);
  const minLen = Math.min(MIN_QUOTE_LENGTH, normalizeForSpanCompare(trimmedSource).length);
  if (normQuote.length === 0 || normQuote.length < minLen) {
    return null;
  }

  const { normalized: normSource, indexMap } = buildNormalizedWithMap(sourceText);

  let searchFrom = 0;
  let foundAt = -1;
  for (let occ = 0; occ <= occurrenceIndex; occ += 1) {
    foundAt = normSource.indexOf(normQuote, searchFrom);
    if (foundAt === -1) return null;
    searchFrom = foundAt + 1;
  }

  const spanStart = indexMap[foundAt];
  const lastNormIdx = foundAt + normQuote.length - 1;
  const lastOrigIdx = indexMap[lastNormIdx];
  if (spanStart === undefined || lastOrigIdx === undefined) {
    return null;
  }

  // Advance end past the final matched character (handling surrogate pairs safely)
  const codeUnit = sourceText.charCodeAt(lastOrigIdx);
  const isHighSurrogate = codeUnit >= 0xd800 && codeUnit <= 0xdbff && lastOrigIdx + 1 < sourceText.length;
  const spanEnd = lastOrigIdx + (isHighSurrogate ? 2 : 1);

  const matchedText = sourceText.slice(spanStart, spanEnd);
  if (normalizeForSpanCompare(matchedText) !== normQuote) {
    return null;
  }

  return { spanStart, spanEnd, matchedText };
}

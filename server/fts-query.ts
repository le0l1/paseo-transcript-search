/**
 * Preprocesses text and queries for FTS5 so English words/prefixes, CJK 2+ char phrases,
 * and code identifiers (`conversation_summaries`, `foo/bar.ts`) all tokenize consistently.
 */

const MAX_TERMS = 24;
/** Start and end of a highlighted term inside highlight() output (SOH and STX). */
export const MARK_START = String.fromCharCode(1);
export const MARK_END = String.fromCharCode(2);
const MARKERS = new RegExp(`[${MARK_START}${MARK_END}]`, "g");

const CJK_RUN = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]+/gu;
const ASCII_TOKEN = /[a-zA-Z0-9]+/g;

function emitTokensFromSegment(segment: string, out: string[], limit = Infinity): void {
  // Extract CJK runs as 2-grams (or single char if length 1) and ASCII alphanumeric runs.
  let lastIndex = 0;
  CJK_RUN.lastIndex = 0;
  for (;;) {
    const match = CJK_RUN.exec(segment);
    const end = match ? match.index : segment.length;
    if (end > lastIndex) {
      const nonCjk = segment.slice(lastIndex, end);
      ASCII_TOKEN.lastIndex = 0;
      let ascii: RegExpExecArray | null;
      while ((ascii = ASCII_TOKEN.exec(nonCjk)) !== null) {
        out.push(ascii[0]);
        if (out.length >= limit) return;
      }
    }
    if (!match) break;
    const run = match[0];
    if (run.length === 1) {
      out.push(run);
      if (out.length >= limit) return;
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        out.push(run.slice(i, i + 2));
        if (out.length >= limit) return;
      }
    }
    lastIndex = match.index + run.length;
  }
}

/**
 * Normalizes text for FTS5 indexing (`chunks.text` and `agent_meta` columns):
 * splits code delimiters (`_`, `.`, `-`, `/`, etc.) into alphanumeric tokens,
 * emits CJK 2-grams for consecutive CJK runs, and preserves single CJK chars.
 */
export function preprocessFtsText(text: string): string {
  if (!text) return "";
  const tokens: string[] = [];
  emitTokensFromSegment(text, tokens);
  return tokens.join(" ");
}

export function tokenizeQuery(query: string): string[] {
  const terms: string[] = [];
  for (const raw of query.split(/\s+/)) {
    const cleaned = raw.replace(/["*]/g, "").trim();
    if (cleaned.length === 0) continue;
    emitTokensFromSegment(cleaned, terms, MAX_TERMS);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

const ASCII_ONLY = /^[a-zA-Z0-9]+$/;

/**
 * Every term is quoted so it is never parsed as FTS5 syntax; the last ASCII term (>= 2 chars)
 * may match as a prefix so results update while typing.
 */
export function buildMatchExpression(
  terms: readonly string[],
  options: { operator: "AND" | "OR"; prefixLast: boolean },
): string | null {
  if (terms.length === 0) return null;
  return terms
    .map((term, index) => {
      const quoted = `"${term.replace(/"/g, '""')}"`;
      const last = index === terms.length - 1;
      return options.prefixLast && last && term.length >= 2 && ASCII_ONLY.test(term) ? `${quoted}*` : quoted;
    })
    .join(` ${options.operator} `);
}

function stripMarkers(value: string): string {
  return value.replace(MARKERS, "");
}

/** The first highlighted term becomes the bold match; other highlights fall back to plain text. */
export function splitSnippetMarkers(snippet: string): { before: string; match: string; after: string } {
  const start = snippet.indexOf(MARK_START);
  const end = start === -1 ? -1 : snippet.indexOf(MARK_END, start + 1);
  if (start === -1 || end === -1) return { before: stripMarkers(snippet), match: "", after: "" };
  return {
    before: stripMarkers(snippet.slice(0, start)),
    match: snippet.slice(start + 1, end),
    after: stripMarkers(snippet.slice(end + 1)),
  };
}

export function hasMarker(value: string | null | undefined): boolean {
  return typeof value === "string" && value.includes(MARK_START);
}

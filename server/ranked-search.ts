import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { AgentMatch, SearchError, Snippet, SnippetRole, searchHistory } from "../shared/contracts";
import type { AgentRecord } from "./census";
import { MARK_END, MARK_START, buildMatchExpression, hasMarker, tokenizeQuery } from "./fts-query";
import { type IndexHandle, META_COLUMNS, getFileMetaCache, rememberLineByteOffset } from "./index-db";
import { type MatchLocator, buildLocator, leadingWindow, windowAround } from "./snippets";

/**
 * Ranked search over the FTS5 index. Two queries run: one over what was said, one over the
 * agents' metadata with per-column weights, and the scores are combined per agent so that a hit
 * in a title, branch, or directory outranks a passing mention deep in a transcript.
 */

type SearchInput = RpcInput<typeof searchHistory>;
type SearchOutput = RpcOutput<typeof searchHistory>;

/** Most body rows examined per search; a very common word stops here. */
const BODY_LIMIT = 3000;
/** Expanded limit when filtering to a strict subset of agents yields few hits. */
const SCOPED_BODY_LIMIT = 15000;
const SCOPED_MIN_HITS = 50;
/** How many of an agent's best chunks contribute to its score. */
const BODY_TOP = 5;
const BODY_TAIL_WEIGHT = 0.3;
const META_WEIGHT = 5.0;
/** bm25() weights for agent_id (unindexed) then the metadata columns, in table order. */
const META_COLUMN_WEIGHTS = [0, 6, 5, 4, 4, 4, 2, 1.5, 1.5];
const ROLE_RANK: Record<SnippetRole, number> = { user: 0, assistant: 1, tool: 2, other: 3 };

interface BodyRow {
  raw_text: string;
  agent_id: string;
  file_id: number | string;
  line: number | string;
  byte_offset: number | string;
  role: string;
  ts: string | null;
  rank: number;
}

interface MetaRow {
  agent_id: string;
  rank: number;
  [highlight: string]: unknown;
}

interface AgentScore {
  rels: number[];
  snippets: Snippet[];
  hitCount: number;
  metaRel: number;
  metaFields: string[];
}

const BODY_SQL = `
  SELECT raw_text, agent_id, file_id, line, byte_offset, role, ts, rank
  FROM chunks
  WHERE chunks MATCH ?1
  ORDER BY rank
  LIMIT ?2`;

const META_SQL = `
  SELECT agent_id, bm25(agent_meta, ${META_COLUMN_WEIGHTS.join(", ")}) AS rank,
         ${META_COLUMNS.map((column, index) => `highlight(agent_meta, ${index + 1}, ?2, ?3) AS h_${column}`).join(", ")}
  FROM agent_meta
  WHERE agent_meta MATCH ?1`;

interface PreparedSearchStatements {
  body: StatementSync;
  meta: StatementSync;
}

const statementCache = new WeakMap<DatabaseSync, PreparedSearchStatements>();

function getPreparedStatements(db: DatabaseSync): PreparedSearchStatements {
  let cached = statementCache.get(db);
  if (!cached) {
    cached = {
      body: db.prepare(BODY_SQL),
      meta: db.prepare(META_SQL),
    };
    statementCache.set(db, cached);
  }
  return cached;
}

function toRole(value: string): SnippetRole {
  return value === "user" || value === "assistant" || value === "tool" ? value : "other";
}

function classifyError(error: unknown): SearchError {
  const message = error instanceof Error ? error.message : String(error);
  if (/fts5: syntax error|no such column|unterminated|malformed MATCH|fts5: phrase/i.test(message)) {
    return { code: "invalid-query", message: "The search text could not be turned into a query." };
  }
  return { code: "index-failed", message: `The search index failed: ${message}` };
}

function activityOf(record: AgentRecord | undefined): number {
  if (!record) return 0;
  return Date.parse(record.lastActivityAt ?? record.updatedAt ?? record.createdAt) || 0;
}

function buildSnippetLocators(query: string, caseSensitive: boolean): MatchLocator[] {
  const locators: MatchLocator[] = [buildLocator(query, { regex: false, caseSensitive })];
  const parts = query.trim().split(/\s+/);
  if (parts.length > 1) {
    for (const part of parts) {
      if (part.length > 0) locators.push(buildLocator(part, { regex: false, caseSensitive }));
    }
  }
  return locators;
}

function highlightRawText(rawText: string, locators: readonly MatchLocator[]): { before: string; match: string; after: string } {
  for (const locate of locators) {
    const hit = locate(rawText);
    if (hit) return windowAround(rawText, hit.index, hit.length);
  }
  return { before: leadingWindow(rawText), match: "", after: "" };
}

export function rankedSearch(
  input: SearchInput,
  handle: IndexHandle,
  records: ReadonlyMap<string, AgentRecord>,
): SearchOutput {
  const startedAt = Date.now();
  const db = handle.db;
  const allowedIds = input.agentIds ? new Set(input.agentIds) : null;
  const terms = tokenizeQuery(input.query);
  const base: SearchOutput = {
    matches: [],
    searchedAgents: 0,
    unsearchableAgents: [],
    durationMs: 0,
    outputTruncated: false,
    mode: "ranked",
  };

  try {
    const fileMeta = getFileMetaCache(db);
    if (allowedIds) {
      let searchedAgents = 0;
      const unsearchableAgents: string[] = [];
      for (const id of input.agentIds!) {
        if (fileMeta.searchableAgents.has(id)) searchedAgents += 1;
        else unsearchableAgents.push(id);
      }
      base.searchedAgents = searchedAgents;
      base.unsearchableAgents = unsearchableAgents;
    } else {
      base.searchedAgents = fileMeta.searchableAgents.size;
      base.unsearchableAgents = [];
    }

    const andExpression = buildMatchExpression(terms, { operator: "AND", prefixLast: true });
    const orExpression = buildMatchExpression(terms, { operator: "OR", prefixLast: true });
    if (!andExpression || !orExpression) {
      return {
        ...base,
        durationMs: Date.now() - startedAt,
        error: { code: "invalid-query", message: "Type a word to search for." },
      };
    }

    const { body: bodyStatement, meta: metaStatement } = getPreparedStatements(db);
    const runBody = (expression: string): { rows: BodyRow[]; truncated: boolean } => {
      const raw = bodyStatement.all(expression, BODY_LIMIT) as unknown as BodyRow[];
      if (!allowedIds) {
        return { rows: raw, truncated: raw.length >= BODY_LIMIT };
      }
      let filtered = raw.filter((row) => allowedIds.has(row.agent_id));
      let limitUsed = BODY_LIMIT;
      let rawCount = raw.length;
      if (filtered.length < SCOPED_MIN_HITS && raw.length >= BODY_LIMIT && allowedIds.size < fileMeta.searchableAgents.size) {
        const expanded = bodyStatement.all(expression, SCOPED_BODY_LIMIT) as unknown as BodyRow[];
        filtered = expanded.filter((row) => allowedIds.has(row.agent_id));
        limitUsed = SCOPED_BODY_LIMIT;
        rawCount = expanded.length;
      }
      return { rows: filtered, truncated: rawCount >= limitUsed };
    };

    let bodyResult = runBody(andExpression);
    let relaxed = false;
    if (bodyResult.rows.length === 0 && terms.length > 1) {
      const orResult = runBody(orExpression);
      if (orResult.rows.length > 0) {
        bodyResult = orResult;
        relaxed = true;
      }
    }
    const bodyRows = bodyResult.rows;
    const rawMetaRows = metaStatement.all(orExpression, MARK_START, MARK_END) as unknown as MetaRow[];
    const metaRows = allowedIds ? rawMetaRows.filter((row) => allowedIds.has(row.agent_id)) : rawMetaRows;

    const locators = buildSnippetLocators(input.query, input.caseSensitive);
    const agents = new Map<string, AgentScore>();
    const scoreOf = (agentId: string): AgentScore => {
      let entry = agents.get(agentId);
      if (!entry) {
        entry = { rels: [], snippets: [], hitCount: 0, metaRel: 0, metaFields: [] };
        agents.set(agentId, entry);
      }
      return entry;
    };

    for (const row of bodyRows) {
      const entry = scoreOf(row.agent_id);
      const rel = -Number(row.rank);
      entry.hitCount += 1;
      if (entry.rels.length < BODY_TOP) entry.rels.push(rel);
      if (entry.snippets.length < input.perAgentLimit) {
        const meta = fileMeta.byFileId.get(Number(row.file_id));
        const lineNumber = Math.max(1, Number(row.line) || 1);
        if (meta?.fileName && row.byte_offset !== undefined && row.byte_offset !== null) {
          rememberLineByteOffset(row.agent_id, meta.fileName, lineNumber, Number(row.byte_offset));
        }
        const parts = highlightRawText(row.raw_text ?? "", locators);
        entry.snippets.push({
          file: meta?.kind ?? "main",
          ...(meta?.fileName ? { fileName: meta.fileName } : {}),
          lineNumber,
          role: toRole(row.role),
          before: parts.before,
          match: parts.match,
          after: parts.after,
          ...(row.ts ? { timestamp: row.ts } : {}),
          score: rel,
        });
      }
    }
    for (const row of metaRows) {
      const entry = scoreOf(row.agent_id);
      entry.metaRel = Math.max(entry.metaRel, -Number(row.rank));
      entry.metaFields = META_COLUMNS.filter((column) => hasMarker(row[`h_${column}`] as string | null));
    }

    const matches: (AgentMatch & { score: number })[] = [];
    for (const [agentId, entry] of agents) {
      const [top = 0, ...rest] = entry.rels;
      const bodyScore = top + BODY_TAIL_WEIGHT * rest.reduce((sum, value) => sum + value, 0);
      const score = META_WEIGHT * entry.metaRel + bodyScore;
      // Within an agent, the best-ranked chunks come first; a person's words beat the agent's on ties.
      entry.snippets.sort(
        (a, b) => (b.score ?? 0) - (a.score ?? 0) || ROLE_RANK[a.role] - ROLE_RANK[b.role] || a.lineNumber - b.lineNumber,
      );
      matches.push({
        agentId,
        snippets: entry.snippets,
        truncated: entry.hitCount > entry.snippets.length,
        hitCount: entry.hitCount,
        score,
        ...(entry.metaRel > 0 ? { metadataHit: true, metadataFields: entry.metaFields } : {}),
      });
    }
    matches.sort(
      (a, b) => b.score - a.score || activityOf(records.get(b.agentId)) - activityOf(records.get(a.agentId)),
    );

    return {
      ...base,
      matches,
      durationMs: Date.now() - startedAt,
      outputTruncated: bodyResult.truncated,
      ...(relaxed ? { relaxed } : {}),
    };
  } catch (error) {
    return { ...base, durationMs: Date.now() - startedAt, error: classifyError(error) };
  }
}

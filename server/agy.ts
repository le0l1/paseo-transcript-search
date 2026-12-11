import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { AgentRecord } from "./census";

/**
 * Strictly read-only integration with Antigravity (AGY) sessions stored under
 * `$ANTIGRAVITY_DATA_DIR` (default `~/.gemini/antigravity-cli`).
 */

export const AGY_ID_PREFIX = "agy:";
export const AGY_FTS_PREFIX = "agy-fts://";

type SqliteModule = typeof import("node:sqlite");

function loadSqlite(): SqliteModule | null {
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== "function") return null;
  try {
    const loaded = getBuiltin.call(process, "node:sqlite") as SqliteModule | undefined;
    return loaded && typeof loaded.DatabaseSync === "function" ? loaded : null;
  } catch {
    return null;
  }
}

export function agyDataDir(): string {
  return process.env.ANTIGRAVITY_DATA_DIR?.trim() || join(homedir(), ".gemini", "antigravity-cli");
}

export function isAgyAgentId(agentId: string): boolean {
  return agentId.startsWith(AGY_ID_PREFIX);
}

export function agyConversationId(agentId: string): string {
  return agentId.startsWith(AGY_ID_PREFIX) ? agentId.slice(AGY_ID_PREFIX.length) : agentId;
}

export function agyTranscriptPath(agentId: string): string {
  const id = agyConversationId(agentId);
  return join(agyDataDir(), "brain", id, ".system_generated", "logs", "transcript.jsonl");
}

export function agyTranscriptPathForId(conversationId: string): string {
  return join(agyDataDir(), "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

export function isAgyFtsPath(path: string): boolean {
  return path.startsWith(AGY_FTS_PREFIX);
}

export function agyFtsPath(agentId: string): string {
  return `${AGY_FTS_PREFIX}${agyConversationId(agentId)}`;
}

export function agyFtsPathForId(conversationId: string): string {
  return `${AGY_FTS_PREFIX}${conversationId}`;
}

export function agyFtsConversationId(path: string): string {
  return path.startsWith(AGY_FTS_PREFIX) ? path.slice(AGY_FTS_PREFIX.length) : path;
}

function parseAgyHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith("plugin:")) value = value.slice("plugin:".length).trim();
  if (!value) return null;
  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as {
        data?: { sessionId?: unknown; conversationId?: unknown };
        sessionId?: unknown;
        conversationId?: unknown;
      };
      const candidate =
        parsed?.data?.sessionId ?? parsed?.data?.conversationId ?? parsed?.sessionId ?? parsed?.conversationId;
      return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
    } catch {
      return null;
    }
  }
  return value;
}

export function extractAgyConversationId(
  record: Pick<AgentRecord, "id" | "provider" | "persistence">,
): string | null {
  if (record.id.startsWith(AGY_ID_PREFIX)) return record.id.slice(AGY_ID_PREFIX.length);
  if (record.provider === "antigravity") {
    return parseAgyHandle(record.persistence?.sessionId) ?? parseAgyHandle(record.persistence?.nativeHandle);
  }
  return null;
}

/** Parses `workspace_uris` JSON array (e.g. `["file:///Users/..."]`) into a local directory path. */
export function parseAgyWorkspaceCwd(workspaceUris: string | null | undefined): string {
  if (!workspaceUris) return "";
  try {
    const parsed: unknown = JSON.parse(workspaceUris);
    if (!Array.isArray(parsed)) return "";
    for (const item of parsed) {
      if (typeof item !== "string" || item.length === 0) continue;
      if (item.startsWith("file://")) {
        try {
          return fileURLToPath(item);
        } catch {
          return decodeURIComponent(item.slice("file://".length));
        }
      }
      return item;
    }
  } catch {
    // Ignore malformed workspace_uris
  }
  return "";
}

function normalizeTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const isoCandidate = value.includes("T") ? value : value.replace(" ", "T");
  const ms = Date.parse(isoCandidate);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function mapAgyStatus(status: string | null | undefined): string {
  switch (status) {
    case "CASCADE_RUN_STATUS_RUNNING":
      return "running";
    case "CASCADE_RUN_STATUS_ERROR":
      return "error";
    case "CASCADE_RUN_STATUS_IDLE":
      return "idle";
    default:
      return "unknown";
  }
}

interface SummaryRow {
  conversation_id: string;
  title: string;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  last_user_input_time: string;
}

let cachedDbKey: string | null = null;
let cachedRecords: AgentRecord[] = [];
let cachedFtsIds = new Set<string>();

export function clearAgyCache(): void {
  cachedDbKey = null;
  cachedRecords = [];
  cachedFtsIds = new Set<string>();
}

async function agyDbVersionKey(dbPath: string): Promise<string | null> {
  let info: { mtimeMs: number; size: number };
  try {
    info = await stat(dbPath);
  } catch {
    return null;
  }
  let walKey = "";
  try {
    const walInfo = await stat(`${dbPath}-wal`);
    walKey = `:${walInfo.mtimeMs}:${walInfo.size}`;
  } catch {
    // No -wal file present.
  }
  return `${dbPath}:${info.mtimeMs}:${info.size}${walKey}`;
}

/**
 * Loads top-level AGY sessions from `conversation_summaries.db` in read-only mode.
 * Returns `[]` gracefully if SQLite is unavailable or the DB is missing/unreadable.
 */
export async function loadAgyAgentRecords(): Promise<AgentRecord[]> {
  const sqlite = loadSqlite();
  if (!sqlite) return [];
  const dbPath = join(agyDataDir(), "conversation_summaries.db");
  const key = await agyDbVersionKey(dbPath);
  if (!key) return [];
  if (cachedDbKey === key) return cachedRecords;

  let db: DatabaseSync | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, last_modified_time, workspace_uris, status, last_user_input_time
         FROM conversation_summaries
         WHERE COALESCE(parent_conversation_id, '') = ''`,
      )
      .all() as unknown as SummaryRow[];

    const records: AgentRecord[] = [];
    for (const row of rows) {
      if (!row.conversation_id) continue;
      const modifiedAt = normalizeTimestamp(row.last_modified_time);
      const userInputAt = normalizeTimestamp(row.last_user_input_time);
      const createdAt = userInputAt ?? modifiedAt ?? new Date(0).toISOString();
      records.push({
        id: `${AGY_ID_PREFIX}${row.conversation_id}`,
        provider: "agy",
        cwd: parseAgyWorkspaceCwd(row.workspace_uris),
        workspaceId: null,
        createdAt,
        updatedAt: modifiedAt,
        lastActivityAt: modifiedAt ?? userInputAt,
        title: row.title || null,
        lastStatus: mapAgyStatus(row.status),
        archivedAt: null,
      });
    }

    const ftsIds = new Set<string>();
    try {
      const ftsRows = db.prepare("SELECT DISTINCT conversation_id FROM conversations_fts").all() as {
        conversation_id: string;
      }[];
      for (const row of ftsRows) {
        if (row.conversation_id) ftsIds.add(row.conversation_id);
      }
    } catch {
      // conversations_fts may not exist in older or minimal DBs.
    }

    cachedDbKey = key;
    cachedRecords = records;
    cachedFtsIds = ftsIds;
    return records;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}

export async function getAgyFtsConversationIds(): Promise<ReadonlySet<string>> {
  const dbPath = join(agyDataDir(), "conversation_summaries.db");
  const key = await agyDbVersionKey(dbPath);
  if (!key) return new Set();
  if (cachedDbKey !== key) {
    await loadAgyAgentRecords();
  }
  return cachedFtsIds;
}

export interface AgyFtsChunk {
  userBody: string;
  agentBody: string;
}

export async function readAgyFtsContent(conversationId: string): Promise<AgyFtsChunk[]> {
  const batch = await readAgyFtsBatch([conversationId]);
  return batch.get(conversationId) ?? [];
}

export async function readAgyFtsBatch(conversationIds: readonly string[]): Promise<Map<string, AgyFtsChunk[]>> {
  const result = new Map<string, AgyFtsChunk[]>();
  if (conversationIds.length === 0) return result;
  const sqlite = loadSqlite();
  if (!sqlite) return result;
  const dbPath = join(agyDataDir(), "conversation_summaries.db");
  const wanted = new Set(conversationIds);
  let db: DatabaseSync | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT conversation_id, user_body, agent_body FROM conversations_fts ORDER BY CAST(chunk_index AS INTEGER) ASC",
      )
      .all() as { conversation_id: string; user_body: string | null; agent_body: string | null }[];
    for (const row of rows) {
      if (!wanted.has(row.conversation_id)) continue;
      let list = result.get(row.conversation_id);
      if (!list) {
        list = [];
        result.set(row.conversation_id, list);
      }
      list.push({
        userBody: row.user_body ?? "",
        agentBody: row.agent_body ?? "",
      });
    }
    return result;
  } catch {
    return result;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}

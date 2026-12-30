import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";
import type {
  AgentStatus,
  AgentSummary,
  ProjectSummary,
  WorkspaceSummary,
  listHistory,
} from "../shared/contracts";
import { AGENT_STATUSES } from "../shared/contracts";
import { type PeriodMode, parseTime, periodCutoffMs } from "../shared/model";
import { clearAgyCache } from "./agy";
import { paseoHome } from "./paseo-home";
import { resolveTranscripts } from "./transcripts";

/**
 * The plugin SDK lists only live workspaces and cannot see archived ones, so the census reads
 * the daemon's own records on disk: agents and workspaces from `$PASEO_HOME/paseo.db` (read-only)
 * and projects from `$PASEO_HOME/projects/projects.json`. Records are re-read only when the file
 * or WAL size/mtime moves.
 *
 * Agent records carry provider credentials in `persistence.metadata`. Queries only extract the
 * non-secret fields declared below and zod validates every record, so credentials never enter
 * JS memory or reach a summary. Raw records are never logged.
 */

const LOG_PREFIX = "[agents-history]";
/** How many agents resolve their transcript files at once. */
const RESOLVE_CONCURRENCY = 16;
const PASEO_DB_TIMEOUT_MS = 5_000;

type SqliteModule = typeof import("node:sqlite");

interface AgentDbRow {
  id: string;
  provider: string;
  cwd: string;
  workspace_id: string | null;
  created_at: string;
  updated_at: string | null;
  last_activity_at: string | null;
  title: string | null;
  last_status: string | null;
  archived_at: string | null;
  internal: number;
  config_model: string | null;
  runtime_model: string | null;
  persistence_provider: string | null;
  persistence_session_id: string | null;
  persistence_native_handle: string | null;
}

const WorkspaceRecordSchema = z.object({
  workspaceId: z.string(),
  projectId: z.string().nullable().optional(),
  cwd: z.string(),
  kind: z.string().nullable().optional(),
  displayName: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  pinnedAt: z.string().nullable().optional(),
  autoArchivedChangeRequestUrl: z.string().nullable().optional(),
  labels: z.array(z.string()).nullable().optional(),
});
export type WorkspaceRecord = z.output<typeof WorkspaceRecordSchema>;

const ProjectRecordSchema = z.object({
  projectId: z.string(),
  rootPath: z.string(),
  kind: z.string().nullable().optional(),
  displayName: z.string().nullable().optional(),
  customName: z.string().nullable().optional(),
  archivedAt: z.string().nullable().optional(),
});
export type ProjectRecord = z.output<typeof ProjectRecordSchema>;

const AgentRecordSchema = z.object({
  id: z.string(),
  provider: z.string(),
  cwd: z.string(),
  workspaceId: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string().nullable().optional(),
  lastActivityAt: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  lastStatus: z.string().nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  internal: z.boolean().optional(),
  config: z.object({ model: z.string().nullable().optional() }).optional(),
  runtimeInfo: z.object({ model: z.string().nullable().optional() }).optional(),
  persistence: z
    .object({
      provider: z.string().optional(),
      sessionId: z.string().nullable().optional(),
      nativeHandle: z.string().nullable().optional(),
      // `metadata` is deliberately not declared: it holds credentials and is stripped here.
    })
    .nullish(),
});
export type AgentRecord = z.output<typeof AgentRecordSchema>;

interface CachedFile<Value> {
  mtimeMs: number;
  size: number;
  value: Value;
}

const AGENT_RECORDS_TTL_MS = 5_000;
const BUILD_CENSUS_TTL_MS = 2_000;

let projectFile: CachedFile<ProjectRecord[]> | null = null;
let workspaceDbCache: { key: string; value: WorkspaceRecord[] } | null = null;
let agentDbCache: { key: string; list: AgentRecord[]; map: Map<string, AgentRecord> } | null = null;
let cachedAgentRecords: { at: number; list: AgentRecord[]; map: Map<string, AgentRecord> } | null = null;
let cachedCensus: { at: number; value: RpcOutput<typeof listHistory> } | null = null;

export function clearCensusCaches(): void {
  projectFile = null;
  workspaceDbCache = null;
  agentDbCache = null;
  cachedAgentRecords = null;
  cachedCensus = null;
  clearAgyCache();
}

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

async function paseoDbVersionKey(dbPath: string): Promise<string | null> {
  let info: { mtimeMs: number; size: number };
  try {
    info = await stat(dbPath);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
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

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { found?: number } | undefined;
  return row?.found === 1;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function readCachedJson<Value>(
  path: string,
  cached: CachedFile<Value> | null | undefined,
  parse: (raw: unknown) => Value,
): Promise<CachedFile<Value> | null> {
  let info: { mtimeMs: number; size: number };
  try {
    info = await stat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  return { mtimeMs: info.mtimeMs, size: info.size, value: parse(raw) };
}

function parseRecordArray<Schema extends z.ZodType>(
  schema: Schema,
  fileName: string,
): (raw: unknown) => z.output<Schema>[] {
  return (raw) => {
    if (!Array.isArray(raw)) {
      console.warn(`${LOG_PREFIX} ${fileName} is not an array; treating as empty`);
      return [];
    }
    const records: z.output<Schema>[] = [];
    for (const candidate of raw) {
      const parsed = schema.safeParse(candidate);
      if (parsed.success) records.push(parsed.data);
      else console.warn(`${LOG_PREFIX} ignoring invalid record in ${fileName}`);
    }
    return records;
  };
}

async function readWorkspaces(): Promise<WorkspaceRecord[]> {
  const sqlite = loadSqlite();
  if (!sqlite) return [];
  const dbPath = join(paseoHome(), "paseo.db");
  const key = await paseoDbVersionKey(dbPath);
  if (!key) return [];
  if (workspaceDbCache?.key === key) return workspaceDbCache.value;

  let db: DatabaseSync | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: PASEO_DB_TIMEOUT_MS });
    if (!hasTable(db, "workspaces")) return [];
    const rows = db.prepare("SELECT record_json FROM workspaces").all() as { record_json: string }[];
    const records: WorkspaceRecord[] = [];
    for (const row of rows) {
      try {
        const parsed = WorkspaceRecordSchema.safeParse(JSON.parse(row.record_json));
        if (parsed.success) records.push(parsed.data);
        else console.warn(`${LOG_PREFIX} ignoring invalid workspace record in paseo.db`);
      } catch {
        console.warn(`${LOG_PREFIX} ignoring malformed workspace json in paseo.db`);
      }
    }
    workspaceDbCache = { key, value: records };
    return records;
  } catch (error) {
    if (workspaceDbCache) {
      console.warn(`${LOG_PREFIX} could not re-read workspaces from paseo.db; keeping the last copy`);
      return workspaceDbCache.value;
    }
    throw error;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

async function readProjects(): Promise<ProjectRecord[]> {
  const path = join(paseoHome(), "projects", "projects.json");
  try {
    projectFile = await readCachedJson(
      path,
      projectFile,
      parseRecordArray(ProjectRecordSchema, "projects.json"),
    );
  } catch (error) {
    if (!projectFile) throw error;
    console.warn(`${LOG_PREFIX} could not re-read projects.json; keeping the last copy`);
  }
  return projectFile?.value ?? [];
}

/** Every stored agent record in paseo.db, archived ones included, internal ones excluded. */
export async function loadAgentRecords(): Promise<AgentRecord[]> {
  if (cachedAgentRecords && Date.now() - cachedAgentRecords.at < AGENT_RECORDS_TTL_MS) {
    return cachedAgentRecords.list;
  }
  const sqlite = loadSqlite();
  if (!sqlite) {
    const map = new Map<string, AgentRecord>();
    cachedAgentRecords = { at: Date.now(), list: [], map };
    return [];
  }
  const dbPath = join(paseoHome(), "paseo.db");
  const key = await paseoDbVersionKey(dbPath);
  if (!key) {
    const map = new Map<string, AgentRecord>();
    cachedAgentRecords = { at: Date.now(), list: [], map };
    return [];
  }
  if (agentDbCache?.key === key) {
    cachedAgentRecords = { at: Date.now(), list: agentDbCache.list, map: agentDbCache.map };
    return agentDbCache.list;
  }

  let db: DatabaseSync | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: PASEO_DB_TIMEOUT_MS });
    if (!hasTable(db, "agents")) {
      const map = new Map<string, AgentRecord>();
      cachedAgentRecords = { at: Date.now(), list: [], map };
      return [];
    }
    const rows = db
      .prepare(
        `SELECT
           id,
           provider,
           cwd,
           workspace_id,
           created_at,
           updated_at,
           last_activity_at,
           title,
           last_status,
           archived_at,
           internal,
           json_extract(record_json, '$.config.model') AS config_model,
           json_extract(record_json, '$.runtimeInfo.model') AS runtime_model,
           json_extract(record_json, '$.persistence.provider') AS persistence_provider,
           json_extract(record_json, '$.persistence.sessionId') AS persistence_session_id,
           json_extract(record_json, '$.persistence.nativeHandle') AS persistence_native_handle
         FROM agents
         WHERE internal = 0`,
      )
      .all() as unknown as AgentDbRow[];

    const records: AgentRecord[] = [];
    for (const row of rows) {
      const hasPersistence =
        row.persistence_provider !== null ||
        row.persistence_session_id !== null ||
        row.persistence_native_handle !== null;
      const parsed = AgentRecordSchema.safeParse({
        id: row.id,
        provider: row.provider,
        cwd: row.cwd,
        workspaceId: row.workspace_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastActivityAt: row.last_activity_at,
        title: row.title,
        lastStatus: row.last_status,
        archivedAt: row.archived_at,
        internal: Boolean(row.internal),
        ...(typeof row.config_model === "string" ? { config: { model: row.config_model } } : {}),
        ...(typeof row.runtime_model === "string" ? { runtimeInfo: { model: row.runtime_model } } : {}),
        persistence: hasPersistence
          ? {
              ...(typeof row.persistence_provider === "string" ? { provider: row.persistence_provider } : {}),
              sessionId: typeof row.persistence_session_id === "string" ? row.persistence_session_id : null,
              nativeHandle: typeof row.persistence_native_handle === "string" ? row.persistence_native_handle : null,
            }
          : null,
      });
      if (parsed.success && !parsed.data.internal) records.push(parsed.data);
      else console.warn(`${LOG_PREFIX} ignoring invalid agent record ${row.id} in paseo.db`);
    }
    const map = new Map(records.map((record) => [record.id, record] as const));
    agentDbCache = { key, list: records, map };
    cachedAgentRecords = { at: Date.now(), list: records, map };
    return records;
  } catch (error) {
    if (agentDbCache) {
      console.warn(`${LOG_PREFIX} could not re-read agents from paseo.db; keeping the last copy`);
      cachedAgentRecords = { at: Date.now(), list: agentDbCache.list, map: agentDbCache.map };
      return agentDbCache.list;
    }
    throw error;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

export async function loadAgentRecordsMap(): Promise<ReadonlyMap<string, AgentRecord>> {
  if (cachedAgentRecords && Date.now() - cachedAgentRecords.at < AGENT_RECORDS_TTL_MS) {
    return cachedAgentRecords.map;
  }
  await loadAgentRecords();
  return cachedAgentRecords!.map;
}

function normalizeCwd(cwd: string): string {
  return resolve(cwd).replace(/[\\/]+$/, "");
}

function normalizeStatus(value: string | null | undefined): AgentStatus {
  return (AGENT_STATUSES as readonly string[]).includes(value ?? "")
    ? (value as AgentStatus)
    : "unknown";
}

function toWorkspaceSummary(record: WorkspaceRecord): WorkspaceSummary {
  return {
    workspaceId: record.workspaceId,
    projectId: record.projectId ?? null,
    cwd: record.cwd,
    kind: record.kind ?? null,
    displayName: record.displayName ?? null,
    title: record.title ?? null,
    branch: record.branch ?? null,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    archivedAt: record.archivedAt ?? null,
    pinnedAt: record.pinnedAt ?? null,
    autoArchivedChangeRequestUrl: record.autoArchivedChangeRequestUrl ?? null,
    labels: record.labels ?? [],
  };
}

function toProjectSummary(record: ProjectRecord): ProjectSummary {
  return {
    projectId: record.projectId,
    displayName: record.displayName ?? null,
    customName: record.customName ?? null,
    rootPath: record.rootPath,
    kind: record.kind ?? null,
    archivedAt: record.archivedAt ?? null,
  };
}

export async function mapWithConcurrency<Item, Result>(
  items: readonly Item[],
  limit: number,
  work: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as Item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface CensusRecords {
  workspaces: WorkspaceRecord[];
  projects: ProjectRecord[];
  agents: AgentRecord[];
}

/** The raw daemon records the census and the search index are both built from. */
export async function loadCensusRecords(): Promise<CensusRecords> {
  const [workspaces, projects, agents] = await Promise.all([
    readWorkspaces(),
    readProjects(),
    loadAgentRecords(),
  ]);
  return { workspaces, projects, agents };
}

export interface WorkspaceLookup {
  byId: Map<string, WorkspaceRecord>;
  byCwd: Map<string, WorkspaceRecord>;
}

export function buildWorkspaceLookup(workspaces: readonly WorkspaceRecord[]): WorkspaceLookup {
  const byId = new Map<string, WorkspaceRecord>();
  const byCwd = new Map<string, WorkspaceRecord>();
  // Archived first so a live workspace sharing the directory wins the cwd fallback.
  const ordered = [...workspaces].sort(
    (a, b) => Number(Boolean(b.archivedAt)) - Number(Boolean(a.archivedAt)),
  );
  for (const record of ordered) {
    byId.set(record.workspaceId, record);
    byCwd.set(normalizeCwd(record.cwd), record);
  }
  return { byId, byCwd };
}

/** The workspace an agent belongs to: by id when the record still exists, else by directory. */
export function resolveWorkspace(record: AgentRecord, lookup: WorkspaceLookup): WorkspaceRecord | null {
  if (record.workspaceId) {
    const byId = lookup.byId.get(record.workspaceId);
    if (byId) return byId;
  }
  return lookup.byCwd.get(normalizeCwd(record.cwd)) ?? null;
}

export async function buildCensus(options?: { period?: PeriodMode }): Promise<RpcOutput<typeof listHistory>> {
  let full: RpcOutput<typeof listHistory>;
  if (cachedCensus && Date.now() - cachedCensus.at < BUILD_CENSUS_TTL_MS) {
    full = cachedCensus.value;
  } else {
    const { workspaces: workspaceRecords, projects: projectRecords, agents: agentRecords } =
      await loadCensusRecords();
    const lookup = buildWorkspaceLookup(workspaceRecords);

    const agents = await mapWithConcurrency(agentRecords, RESOLVE_CONCURRENCY, async (record) => {
      const workspaceId = resolveWorkspace(record, lookup)?.workspaceId ?? null;
      const resolution = await resolveTranscripts(record);
      const summary: AgentSummary = {
        id: record.id,
        workspaceId,
        provider: record.provider,
        title: record.title ?? null,
        status: normalizeStatus(record.lastStatus),
        archivedAt: record.archivedAt ?? null,
        createdAt: record.createdAt,
        lastActivityAt: record.lastActivityAt ?? record.updatedAt ?? null,
        model: record.config?.model ?? record.runtimeInfo?.model ?? null,
        transcript: {
          searchable: resolution.files.length > 0,
          ...(resolution.reason ? { reason: resolution.reason } : {}),
          fileCount: resolution.files.length,
        },
      };
      return summary;
    });

    full = {
      projects: projectRecords.map(toProjectSummary),
      workspaces: workspaceRecords.map(toWorkspaceSummary),
      agents,
      generatedAt: new Date().toISOString(),
    };
    cachedCensus = { at: Date.now(), value: full };
  }

  const period = options?.period ?? "all";
  const cutoff = periodCutoffMs(period);
  if (cutoff === null) return full;

  const agents = full.agents.filter(
    (agent) => Math.max(parseTime(agent.lastActivityAt), parseTime(agent.createdAt)) >= cutoff,
  );
  const usedWorkspaceIds = new Set<string>();
  for (const agent of agents) {
    if (agent.workspaceId) usedWorkspaceIds.add(agent.workspaceId);
  }
  const workspaces = full.workspaces.filter(
    (workspace) => usedWorkspaceIds.has(workspace.workspaceId) || !workspace.archivedAt,
  );
  const usedProjectIds = new Set<string>();
  for (const workspace of workspaces) {
    if (workspace.projectId) usedProjectIds.add(workspace.projectId);
  }
  const projects = full.projects.filter((project) => usedProjectIds.has(project.projectId));

  return {
    projects,
    workspaces,
    agents,
    generatedAt: full.generatedAt,
  };
}

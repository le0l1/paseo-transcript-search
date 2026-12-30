import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";

import { clearAgyCache, extractAgyConversationId, loadAgyAgentRecords, parseAgyWorkspaceCwd } from "../server/agy";
import { type AgentRecord, buildCensus, clearCensusCaches } from "../server/census";
import { excerptForAgent, readFileExcerpt } from "../server/excerpt";
import { buildMatchExpression, preprocessFtsText, tokenizeQuery } from "../server/fts-query";
import { META_COLUMNS, closeIndex, invalidateFileMetaCache, openIndex } from "../server/index-db";
import { getIndexHandle, requestSync, stopIndexer } from "../server/indexer";
import { rankedSearch } from "../server/ranked-search";
import { restoreArchivedAgent } from "../server/restore-agent";
import { runSearch } from "../server/search";
import { classifyLine, stripAgyUserTags } from "../server/snippets";
import { clearTranscriptCaches } from "../server/transcripts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.PASEO_AGENTS_HISTORY_DB;
  delete process.env.ANTIGRAVITY_DATA_DIR;
  delete process.env.PASEO_HOME;
  clearCensusCaches();
  clearTranscriptCaches();
  clearAgyCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CJK 2-gram and code identifier FTS5 indexing & ranked search", () => {
  it("tokenizes CJK phrases, single CJK chars, and code identifiers consistently", () => {
    const processed = preprocessFtsText("优化工作台 conversation_summaries foo/bar.ts 猫");
    assert.equal(processed, "优化 化工 工作 作台 conversation summaries foo bar ts 猫");

    assert.deepEqual(tokenizeQuery("优化"), ["优化"]);
    assert.deepEqual(tokenizeQuery("工作台"), ["工作", "作台"]);
    assert.deepEqual(tokenizeQuery("conversation_summaries"), ["conversation", "summaries"]);

    const expr = buildMatchExpression(["工作", "作台"], { operator: "AND", prefixLast: true });
    assert.equal(expr, '"工作" AND "作台"');
  });

  it("indexes and ranks CJK, code identifiers, and metadata with exact raw_text highlights", () => {
    const dir = makeTempDir("ts-fts-");
    process.env.PASEO_AGENTS_HISTORY_DB = join(dir, "search.sqlite");
    const opened = openIndex();
    assert.equal(opened.ok, true);
    if (!opened.ok) return;

    const { handle } = opened;
    const { db } = handle;
    try {
      db.prepare("INSERT INTO files (id, path, agent_id, provider, kind) VALUES (1, '/tmp/a.jsonl', 'agent-1', 'agy', 'main')").run();
      db.prepare("INSERT INTO files (id, path, agent_id, provider, kind) VALUES (2, '/tmp/b.jsonl', 'agent-2', 'claude', 'main')").run();
      invalidateFileMetaCache(db);

      const raw1 = "我们需要优化工作台上的 conversation_summaries 查询延迟。";
      const raw2 = "Another unrelated transcript about cooking pasta.";
      db.prepare(
        "INSERT INTO chunks (text, raw_text, agent_id, file_id, line, byte_offset, role, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(preprocessFtsText(raw1), raw1, "agent-1", 1, 12, 512, "user", "2026-12-11T00:00:00.000Z");
      db.prepare(
        "INSERT INTO chunks (text, raw_text, agent_id, file_id, line, byte_offset, role, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(preprocessFtsText(raw2), raw2, "agent-2", 2, 3, 128, "assistant", "2026-12-11T00:00:00.000Z");

      const metaValues = META_COLUMNS.map((col) =>
        col === "title" ? preprocessFtsText("优化工作台插件") : col === "provider" ? "agy" : "",
      );
      db.prepare(`INSERT INTO agent_meta (agent_id, ${META_COLUMNS.join(", ")}) VALUES (?, ${META_COLUMNS.map(() => "?").join(", ")})`).run(
        "agent-1",
        ...metaValues,
      );

      const records = new Map<string, AgentRecord>([
        ["agent-1", { id: "agent-1", provider: "agy", cwd: "/tmp", createdAt: "2026-12-11T00:00:00.000Z" }],
        ["agent-2", { id: "agent-2", provider: "claude", cwd: "/tmp", createdAt: "2026-12-11T00:00:00.000Z" }],
      ]);

      // CJK 2-char phrase
      const resCjk2 = rankedSearch(
        { query: "优化", mode: "ranked", regex: false, caseSensitive: false, agentIds: ["agent-1", "agent-2"], perAgentLimit: 3 },
        handle,
        records,
      );
      assert.equal(resCjk2.matches.length, 1);
      assert.equal(resCjk2.matches[0]?.agentId, "agent-1");
      assert.equal(resCjk2.matches[0]?.metadataHit, true);
      assert.equal(resCjk2.matches[0]?.snippets[0]?.match, "优化");
      assert.ok(resCjk2.matches[0]?.snippets[0]?.after.includes("工作台"));

      // CJK 3-char phrase
      const resCjk3 = rankedSearch(
        { query: "工作台", mode: "ranked", regex: false, caseSensitive: false, agentIds: ["agent-1", "agent-2"], perAgentLimit: 3 },
        handle,
        records,
      );
      assert.equal(resCjk3.matches.length, 1);
      assert.equal(resCjk3.matches[0]?.snippets[0]?.match, "工作台");

      // Code identifier with underscore
      const resCode = rankedSearch(
        { query: "conversation_summaries", mode: "ranked", regex: false, caseSensitive: false, agentIds: ["agent-1", "agent-2"], perAgentLimit: 3 },
        handle,
        records,
      );
      assert.equal(resCode.matches.length, 1);
      assert.equal(resCode.matches[0]?.snippets[0]?.match, "conversation_summaries");
    } finally {
      closeIndex(handle);
    }
  });
});

describe("AGY transcript parsing & DB loading", () => {
  it("strips wrapper tags from USER_INPUT and classifies PLANNER_RESPONSE & GENERIC", () => {
    const rawUser =
      "<USER_REQUEST>\n帮我优化搜索速度\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime: now\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nchanged\n</USER_SETTINGS_CHANGE>";
    assert.equal(stripAgyUserTags(rawUser), "帮我优化搜索速度");

    const userLine = JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-11T03:00:00Z",
      content: rawUser,
    });
    const parsedUser = classifyLine(userLine, "agy");
    assert.deepEqual(parsedUser, {
      role: "user",
      text: "帮我优化搜索速度",
      timestamp: "2026-12-11T03:00:00Z",
    });

    const assistantLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      created_at: "2026-12-11T03:00:05Z",
      content: "好的，我来优化。",
    });
    assert.deepEqual(classifyLine(assistantLine, "agy"), {
      role: "assistant",
      text: "好的，我来优化。",
      timestamp: "2026-12-11T03:00:05Z",
    });

    const toolCallLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      created_at: "2026-12-11T03:00:06Z",
      tool_calls: [{ name: "read_file", arguments: { Path: "/tmp/a.ts" } }],
    });
    const parsedTool = classifyLine(toolCallLine, "agy");
    assert.equal(parsedTool?.role, "tool");
    assert.ok(parsedTool?.text.includes("read_file"));

    const genericLine = JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      content: "noisy raw tool output",
    });
    assert.equal(classifyLine(genericLine, "agy")?.role, "other");
  });

  it("filters out child sessions and maps file:// workspace URIs", async () => {
    const dir = makeTempDir("ts-agy-");
    process.env.ANTIGRAVITY_DATA_DIR = dir;
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "top-1",
      "Top Level Session",
      "2026-12-11 03:10:00+00:00",
      '["file:///Users/test/my%20project"]',
      "CASCADE_RUN_STATUS_IDLE",
      "",
      "2026-12-11 03:09:00+00:00",
    );
    db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "child-1",
      "Child Subagent",
      "2026-12-11 03:10:00+00:00",
      '["file:///Users/test/my%20project"]',
      "CASCADE_RUN_STATUS_IDLE",
      "top-1",
      "2026-12-11 03:09:00+00:00",
    );
    db.close();

    const records = await loadAgyAgentRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.id, "agy:top-1");
    assert.equal(records[0]?.provider, "agy");
    assert.equal(records[0]?.cwd, "/Users/test/my project");
    assert.equal(records[0]?.lastStatus, "idle");
    assert.equal(parseAgyWorkspaceCwd('["file:///Users/foo/bar"]'), "/Users/foo/bar");
  });

  it("rejects restoreArchivedAgent for agy:* IDs", async () => {
    await assert.rejects(
      () => restoreArchivedAgent("agy:1234", {} as never),
      /read-only|cannot be restored/i,
    );
  });
});

describe("Fast excerpt seeking with byteOffset and fallback", () => {
  it("seeks directly to byteOffset and falls back cleanly on stale offset", async () => {
    const dir = makeTempDir("ts-excerpt-");
    const filePath = join(dir, "transcript.jsonl");
    const lines = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Opening question</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", content: "First answer" }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Second question</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", content: "Target answer with keyword" }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Followup</USER_REQUEST>" }),
    ];
    const content = lines.join("\n") + "\n";
    writeFileSync(filePath, content, "utf8");

    const targetOffset = Buffer.byteLength(lines.slice(0, 3).join("\n") + "\n", "utf8");
    const fast = await readFileExcerpt(filePath, "agy", {
      lineNumber: 4,
      byteOffset: targetOffset,
      radius: 1,
      query: "keyword",
    });
    assert.equal(fast.target, 1);
    assert.equal(fast.messages[1]?.line, 4);
    assert.equal(fast.messages[1]?.text, "Target answer with keyword");
    assert.equal(fast.messages[0]?.line, 3);
    assert.equal(fast.messages[2]?.line, 5);
    assert.equal(fast.opening?.line, 1);
    assert.equal(fast.opening?.text, "Opening question");

    // Stale/mid-line byteOffset should fall back to linear scan and still succeed.
    const fallback = await readFileExcerpt(filePath, "agy", {
      lineNumber: 4,
      byteOffset: targetOffset + 5,
      radius: 1,
      query: "keyword",
    });
    assert.equal(fallback.target, 1);
    assert.equal(fallback.messages[1]?.line, 4);
    assert.equal(fallback.messages[1]?.text, "Target answer with keyword");
  });
});

describe("AGY conversations_fts historical fallback", () => {
  it("indexes, searches, and previews Paseo antigravity sessions without transcript.jsonl on disk", async () => {
    const dir = makeTempDir("ts-agy-fts-");
    const paseoDir = makeTempDir("ts-paseo-");
    process.env.ANTIGRAVITY_DATA_DIR = dir;
    process.env.PASEO_HOME = paseoDir;
    process.env.PASEO_AGENTS_HISTORY_DB = join(dir, "search.sqlite");

    const nowIso = new Date().toISOString();
    const paseoId = "22222222-2222-4222-8222-222222222222";

    const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED,
        chunk_index UNINDEXED,
        user_body,
        agent_body
      );
    `);
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "hist-1",
      "历史会话搜索",
      nowIso,
      '["file:///Users/test/repo"]',
      "CASCADE_RUN_STATUS_IDLE",
      "",
      nowIso,
    );
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "external-only-999",
      "External Only",
      nowIso,
      '["file:///Users/test/repo"]',
      "CASCADE_RUN_STATUS_IDLE",
      "",
      nowIso,
    );
    db.prepare("INSERT INTO conversations_fts (conversation_id, chunk_index, user_body, agent_body) VALUES (?, ?, ?, ?)").run(
      "hist-1",
      0,
      "如何配置微前端路由",
      "可以通过 qiankun 注册子应用路由。",
    );
    db.prepare("INSERT INTO conversations_fts (conversation_id, chunk_index, user_body, agent_body) VALUES (?, ?, ?, ?)").run(
      "hist-1",
      1,
      "能给个代码示例吗",
      "registerMicroApps([{ name: 'sub-app', activeRule: '/app' }]);",
    );
    db.close();

    const paseoDb = new DatabaseSync(join(paseoDir, "paseo.db"));
    paseoDb.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, cwd TEXT NOT NULL, workspace_id TEXT,
        title TEXT, last_status TEXT NOT NULL, internal INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_activity_at TEXT, archived_at TEXT,
        record_json TEXT NOT NULL
      );
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        archived_at TEXT, record_json TEXT NOT NULL
      );
    `);
    const paseoRec = {
      id: paseoId,
      provider: "antigravity",
      cwd: "/Users/test/repo",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
      title: "历史会话搜索",
      lastStatus: "idle",
      persistence: {
        provider: "antigravity",
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"hist-1"}}',
      },
    };
    paseoDb
      .prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(paseoRec.id, paseoRec.provider, paseoRec.cwd, null, paseoRec.title, paseoRec.lastStatus, 0, paseoRec.createdAt, paseoRec.updatedAt, paseoRec.lastActivityAt, null, JSON.stringify(paseoRec));
    paseoDb.close();

    // 1. Census includes only Paseo-managed sessions (no external agy:*), and marks antigravity searchable via conversations_fts
    const census = await buildCensus();
    assert.deepEqual(
      census.agents.map((a) => a.id),
      [paseoId],
    );
    assert.equal(census.agents[0]?.transcript.searchable, true);
    assert.equal(census.agents[0]?.transcript.fileCount, 1);

    // 2. Indexer indexes the virtual agy-fts:// source and rankedSearch hits it
    requestSync("test");
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const handle = getIndexHandle();
      if (handle) {
        const row = handle.db.prepare("SELECT indexed_at FROM files WHERE agent_id = ?").get(paseoId) as
          | { indexed_at: string | null }
          | undefined;
        if (row?.indexed_at) break;
      }
    }
    const handle = getIndexHandle();
    assert.ok(handle);
    const records = new Map<string, AgentRecord>([
      [paseoId, { id: paseoId, provider: "antigravity", cwd: "/Users/test/repo", createdAt: nowIso }],
    ]);
    const searchRes = rankedSearch(
      { query: "微前端", mode: "ranked", regex: false, caseSensitive: false, agentIds: [paseoId], perAgentLimit: 3 },
      handle,
      records,
    );
    assert.equal(searchRes.matches.length, 1);
    assert.equal(searchRes.matches[0]?.snippets[0]?.match, "微前端");

    // 3. Excerpt preview reads cleanly from conversations_fts
    const excerpt = await excerptForAgent(paseoId, undefined, { lineNumber: 1, radius: 2, query: "微前端" });
    assert.equal(excerpt.target, 0);
    assert.ok(excerpt.messages.some((m) => m.text.includes("微前端路由")));
    assert.ok(excerpt.messages.some((m) => m.text.includes("qiankun")));

    // 4. runSearch with agentIds omitted searches all indexed sessions
    const allRes = await runSearch({
      query: "微前端",
      mode: "ranked",
      regex: false,
      caseSensitive: false,
      perAgentLimit: 3,
    });
    assert.equal(allRes.error, undefined);
    assert.equal(allRes.searchedAgents, 1);
    assert.deepEqual(allRes.unsearchableAgents, []);
    assert.equal(allRes.matches.length, 1);
    assert.equal(allRes.matches[0]?.agentId, paseoId);

    await stopIndexer();
  });

  it("filters buildCensus by period while keeping full census cached", async () => {
    const dir = makeTempDir("ts-period-");
    const paseoDir = makeTempDir("ts-paseo-period-");
    process.env.ANTIGRAVITY_DATA_DIR = dir;
    process.env.PASEO_HOME = paseoDir;

    const now = Date.now();
    const recentIso = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const oldIso = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();

    const paseoDb = new DatabaseSync(join(paseoDir, "paseo.db"));
    paseoDb.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, cwd TEXT NOT NULL, workspace_id TEXT,
        title TEXT, last_status TEXT NOT NULL, internal INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_activity_at TEXT, archived_at TEXT,
        record_json TEXT NOT NULL
      );
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        archived_at TEXT, record_json TEXT NOT NULL
      );
    `);
    const insertAgent = paseoDb.prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const recentRec = { id: "recent-1", provider: "antigravity", cwd: "/Users/test/repo", createdAt: recentIso, updatedAt: recentIso, lastActivityAt: recentIso, title: "Recent Session", lastStatus: "idle" };
    const oldRec = { id: "old-1", provider: "antigravity", cwd: "/Users/test/repo", createdAt: oldIso, updatedAt: oldIso, lastActivityAt: oldIso, title: "Old Session", lastStatus: "idle" };
    for (const rec of [recentRec, oldRec]) {
      insertAgent.run(rec.id, rec.provider, rec.cwd, null, rec.title, rec.lastStatus, 0, rec.createdAt, rec.updatedAt, rec.lastActivityAt, null, JSON.stringify(rec));
    }
    paseoDb.close();

    const weekCensus = await buildCensus({ period: "7d" });
    assert.deepEqual(
      weekCensus.agents.map((a) => a.id),
      ["recent-1"],
    );

    const allCensus = await buildCensus({ period: "all" });
    assert.equal(allCensus.agents.length, 2);

    const defaultCensus = await buildCensus();
    assert.equal(defaultCensus.agents.length, 2);
  });
});

describe("Paseo antigravity ownership migration & Paseo-only census", () => {
  it("extracts conversation IDs from plugin wrappers and plain strings", () => {
    assert.equal(
      extractAgyConversationId({
        id: "paseo-uuid-1",
        provider: "antigravity",
        persistence: { sessionId: 'plugin:{"version":1,"data":{"sessionId":"conv-111"}}' },
      }),
      "conv-111",
    );
    assert.equal(
      extractAgyConversationId({
        id: "paseo-uuid-2",
        provider: "antigravity",
        persistence: { sessionId: 'plugin:{"version":1,"data":{"conversationId":"conv-222"}}' },
      }),
      "conv-222",
    );
    assert.equal(
      extractAgyConversationId({
        id: "paseo-uuid-3",
        provider: "antigravity",
        persistence: { nativeHandle: "  conv-333  " },
      }),
      "conv-333",
    );
    assert.equal(
      extractAgyConversationId({
        id: "agy:conv-444",
        provider: "agy",
      }),
      "conv-444",
    );
    assert.equal(
      extractAgyConversationId({
        id: "paseo-claude",
        provider: "claude",
        persistence: { sessionId: "abc" },
      }),
      null,
    );
  });

  it("excludes external AGY DB rows from census and migrates index ownership to Paseo UUID", async () => {
    const dir = makeTempDir("ts-dedupe-agy-");
    const paseoDir = makeTempDir("ts-dedupe-paseo-");
    process.env.ANTIGRAVITY_DATA_DIR = dir;
    process.env.PASEO_HOME = paseoDir;
    process.env.PASEO_AGENTS_HISTORY_DB = join(dir, "search.sqlite");

    const nowIso = new Date().toISOString();
    const convId = "conv-shared-123";
    const paseoId = "11111111-1111-4111-8111-111111111111";

    // Create AGY DB with conv-shared-123 and an unrelated external AGY session conv-ext-456
    const agyDb = new DatabaseSync(join(dir, "conversation_summaries.db"));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED,
        chunk_index UNINDEXED,
        user_body,
        agent_body
      );
    `);
    agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      convId,
      "Shared Antigravity Session",
      nowIso,
      '["file:///Users/test/repo"]',
      "CASCADE_RUN_STATUS_IDLE",
      "",
      nowIso,
    );
    agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "conv-ext-456",
      "External Only Session",
      nowIso,
      '["file:///Users/test/repo"]',
      "CASCADE_RUN_STATUS_IDLE",
      "",
      nowIso,
    );
    agyDb.prepare("INSERT INTO conversations_fts (conversation_id, chunk_index, user_body, agent_body) VALUES (?, ?, ?, ?)").run(
      convId,
      0,
      "优化 Paseo Antigravity 去重逻辑",
      "已完成去重与索引迁移。",
    );
    agyDb.close();

    // Pre-populate index as if agy:<convId> previously owned agy-fts://<convId>
    const opened = openIndex();
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    opened.handle.db
      .prepare(
        "INSERT INTO files (id, path, agent_id, provider, kind, size, mtime_ms, head_hash, byte_offset, line_count, chunk_count, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        1,
        `agy-fts://${convId}`,
        `agy:${convId}`,
        "agy",
        "main",
        1,
        Date.parse(nowIso),
        "",
        1,
        1,
        1,
        nowIso,
      );
    opened.handle.db
      .prepare("INSERT INTO chunks (text, raw_text, agent_id, file_id, line, byte_offset, role, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        preprocessFtsText("优化 Paseo Antigravity 去重逻辑"),
        "优化 Paseo Antigravity 去重逻辑",
        `agy:${convId}`,
        1,
        1,
        0,
        "user",
        null,
      );
    closeIndex(opened.handle);

    // Create Paseo antigravity agent record claiming conv-shared-123
    const paseoDb = new DatabaseSync(join(paseoDir, "paseo.db"));
    paseoDb.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, cwd TEXT NOT NULL, workspace_id TEXT,
        title TEXT, last_status TEXT NOT NULL, internal INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_activity_at TEXT, archived_at TEXT,
        record_json TEXT NOT NULL
      );
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        archived_at TEXT, record_json TEXT NOT NULL
      );
    `);
    const dedupeRec = {
      id: paseoId,
      provider: "antigravity",
      cwd: "/Users/test/repo",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
      title: "Shared Antigravity Session",
      lastStatus: "idle",
      persistence: {
        provider: "antigravity",
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: convId } })}`,
      },
    };
    paseoDb
      .prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(dedupeRec.id, dedupeRec.provider, dedupeRec.cwd, null, dedupeRec.title, dedupeRec.lastStatus, 0, dedupeRec.createdAt, dedupeRec.updatedAt, dedupeRec.lastActivityAt, null, JSON.stringify(dedupeRec));
    paseoDb.close();

    // 1. Census keeps ONLY Paseo-managed sessions (no external agy:* sessions)
    const census = await buildCensus();
    const ids = census.agents.map((a) => a.id);
    assert.deepEqual(ids, [paseoId]);
    assert.equal(census.agents[0]?.transcript.searchable, true);

    // 2. Indexer migrates ownership of agy-fts://<convId> to paseoId
    requestSync("dedupe-test");
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const handle = getIndexHandle();
      if (handle) {
        const row = handle.db.prepare("SELECT agent_id FROM files WHERE path = ?").get(`agy-fts://${convId}`) as
          | { agent_id: string }
          | undefined;
        if (row?.agent_id === paseoId) break;
      }
    }

    const searchRes = await runSearch({
      query: "去重逻辑",
      mode: "ranked",
      regex: false,
      caseSensitive: false,
      perAgentLimit: 3,
    });
    assert.equal(searchRes.matches.length, 1);
    assert.equal(searchRes.matches[0]?.agentId, paseoId);

    await stopIndexer();
  });
});

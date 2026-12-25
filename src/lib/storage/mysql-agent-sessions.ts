import crypto from "crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { nanoid } from "nanoid";
import type { UIMessage } from "ai";
import { sanitizeStoredMessages } from "@/lib/agent/sanitize-agent-messages";
import { stripFilePartsForStorage } from "@/lib/ai/message-attachments";
import { agentSessions, agentSessionWorkspaces } from "@/lib/db/schema";
import {
  AgentHistoryRequestError,
  assertHistoryId,
  HISTORY_ID_RE,
  indexIsMigratable,
  nextAgentName,
  parseOpenCodeSnapshot,
  trimAgentSessionName,
  type AgentHistoryIndex,
  type AgentHistoryStore,
  type AgentSessionMeta,
  type CosSessionBodyStore,
  type OpenCodeTranscriptSnapshot,
} from "./agent-history-types";

const LOCK_TIMEOUT_SECONDS = 15;
const schema = { agentSessions, agentSessionWorkspaces };

export interface WorkspaceDirectoryRow {
  ownerUserId: string;
  workspaceId: string;
  activeSessionId: string;
  cosImported: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSessionRow {
  ownerUserId: string;
  workspaceId: string;
  id: string;
  name: string;
  messageCount: number;
  hasCosBody: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSessionDirectory {
  withWorkspaceLock<T>(ownerUserId: string, workspaceId: string, fn: () => Promise<T>): Promise<T>;
  getWorkspace(ownerUserId: string, workspaceId: string): Promise<WorkspaceDirectoryRow | null>;
  upsertWorkspace(row: WorkspaceDirectoryRow): Promise<void>;
  updateActiveSession(ownerUserId: string, workspaceId: string, activeSessionId: string, updatedAt: string): Promise<void>;
  listSessions(ownerUserId: string, workspaceId: string): Promise<AgentSessionRow[]>;
  getSession(ownerUserId: string, workspaceId: string, sessionId: string): Promise<AgentSessionRow | null>;
  insertSession(row: AgentSessionRow): Promise<void>;
  insertSessionsIgnore(rows: AgentSessionRow[]): Promise<void>;
  updateSession(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
    patch: Partial<Pick<AgentSessionRow, "name" | "messageCount" | "hasCosBody" | "updatedAt">>,
  ): Promise<void>;
  deleteSession(ownerUserId: string, workspaceId: string, sessionId: string): Promise<void>;
  deleteWorkspace(workspaceId: string): Promise<void>;
  getSessionNamesByIds(ownerUserId: string, sessionIds: string[]): Promise<Map<string, string>>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toMeta(row: AgentSessionRow): AgentSessionMeta {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    messageCount: row.messageCount,
  };
}

export function workspaceDirectoryLockName(ownerUserId: string, workspaceId: string): string {
  const hash = crypto.createHash("sha1").update(`${ownerUserId}\0${workspaceId}`).digest("hex");
  return `innoscale_ags_${hash}`;
}

export class MysqlAgentSessionDirectory implements AgentSessionDirectory {
  private readonly db: MySql2Database<typeof schema>;

  constructor(private readonly pool: Pool) {
    this.db = drizzle(pool, { schema, mode: "default" });
  }

  async withWorkspaceLock<T>(ownerUserId: string, workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const lockName = workspaceDirectoryLockName(ownerUserId, workspaceId);
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK(?, ?) AS acquired", [
        lockName,
        LOCK_TIMEOUT_SECONDS,
      ]);
      if (rows[0]?.acquired !== 1) {
        throw new Error("Timed out waiting for workspace agent-session lock");
      }
      try {
        return await fn();
      } finally {
        await connection.query("SELECT RELEASE_LOCK(?)", [lockName]);
      }
    } finally {
      connection.release();
    }
  }

  async getWorkspace(ownerUserId: string, workspaceId: string): Promise<WorkspaceDirectoryRow | null> {
    const rows = await this.db
      .select()
      .from(agentSessionWorkspaces)
      .where(
        and(
          eq(agentSessionWorkspaces.ownerUserId, ownerUserId),
          eq(agentSessionWorkspaces.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async upsertWorkspace(row: WorkspaceDirectoryRow): Promise<void> {
    await this.db
      .insert(agentSessionWorkspaces)
      .values(row)
      .onDuplicateKeyUpdate({
        set: {
          activeSessionId: row.activeSessionId,
          cosImported: row.cosImported,
          updatedAt: row.updatedAt,
        },
      });
  }

  async updateActiveSession(
    ownerUserId: string,
    workspaceId: string,
    activeSessionId: string,
    updatedAt: string,
  ): Promise<void> {
    await this.db
      .update(agentSessionWorkspaces)
      .set({ activeSessionId, updatedAt })
      .where(
        and(
          eq(agentSessionWorkspaces.ownerUserId, ownerUserId),
          eq(agentSessionWorkspaces.workspaceId, workspaceId),
        ),
      );
  }

  async listSessions(ownerUserId: string, workspaceId: string): Promise<AgentSessionRow[]> {
    return this.db
      .select()
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.ownerUserId, ownerUserId),
          eq(agentSessions.workspaceId, workspaceId),
        ),
      )
      .orderBy(asc(agentSessions.sortOrder), asc(agentSessions.createdAt));
  }

  async getSession(ownerUserId: string, workspaceId: string, sessionId: string): Promise<AgentSessionRow | null> {
    const rows = await this.db
      .select()
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.ownerUserId, ownerUserId),
          eq(agentSessions.workspaceId, workspaceId),
          eq(agentSessions.id, sessionId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async insertSession(row: AgentSessionRow): Promise<void> {
    await this.db.insert(agentSessions).values(row);
  }

  async insertSessionsIgnore(rows: AgentSessionRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.insert(agentSessions).values(rows).onDuplicateKeyUpdate({
      set: {
        updatedAt: sql`${agentSessions.updatedAt}`,
      },
    });
  }

  async updateSession(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
    patch: Partial<Pick<AgentSessionRow, "name" | "messageCount" | "hasCosBody" | "updatedAt">>,
  ): Promise<void> {
    if (Object.keys(patch).length === 0) return;
    await this.db
      .update(agentSessions)
      .set(patch)
      .where(
        and(
          eq(agentSessions.ownerUserId, ownerUserId),
          eq(agentSessions.workspaceId, workspaceId),
          eq(agentSessions.id, sessionId),
        ),
      );
  }

  async deleteSession(ownerUserId: string, workspaceId: string, sessionId: string): Promise<void> {
    await this.db
      .delete(agentSessions)
      .where(
        and(
          eq(agentSessions.ownerUserId, ownerUserId),
          eq(agentSessions.workspaceId, workspaceId),
          eq(agentSessions.id, sessionId),
        ),
      );
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.db.delete(agentSessions).where(eq(agentSessions.workspaceId, workspaceId));
    await this.db.delete(agentSessionWorkspaces).where(eq(agentSessionWorkspaces.workspaceId, workspaceId));
  }

  async getSessionNamesByIds(ownerUserId: string, sessionIds: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(sessionIds.filter(Boolean))];
    const result = new Map<string, string>();
    if (unique.length === 0) return result;
    const rows = await this.db
      .select({ id: agentSessions.id, name: agentSessions.name })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.ownerUserId, ownerUserId),
          inArray(agentSessions.id, unique),
        ),
      );
    for (const row of rows) {
      if (row.name) result.set(row.id, row.name);
    }
    return result;
  }
}

/** In-memory AgentSessionDirectory for unit tests. */
export class MemoryAgentSessionDirectory implements AgentSessionDirectory {
  private readonly workspaces = new Map<string, WorkspaceDirectoryRow>();
  private readonly sessions = new Map<string, Map<string, AgentSessionRow>>();
  private readonly locks = new Map<string, Promise<unknown>>();

  private key(ownerUserId: string, workspaceId: string): string {
    return `${ownerUserId}\0${workspaceId}`;
  }

  async withWorkspaceLock<T>(ownerUserId: string, workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const k = this.key(ownerUserId, workspaceId);
    const prev = this.locks.get(k) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(k, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(k) === settled) this.locks.delete(k);
    }
  }

  async getWorkspace(ownerUserId: string, workspaceId: string): Promise<WorkspaceDirectoryRow | null> {
    const row = this.workspaces.get(this.key(ownerUserId, workspaceId));
    return row ? { ...row } : null;
  }

  async upsertWorkspace(row: WorkspaceDirectoryRow): Promise<void> {
    this.workspaces.set(this.key(row.ownerUserId, row.workspaceId), { ...row });
  }

  async updateActiveSession(
    ownerUserId: string,
    workspaceId: string,
    activeSessionId: string,
    updatedAt: string,
  ): Promise<void> {
    const existing = this.workspaces.get(this.key(ownerUserId, workspaceId));
    if (existing) {
      this.workspaces.set(this.key(ownerUserId, workspaceId), { ...existing, activeSessionId, updatedAt });
    }
  }

  async listSessions(ownerUserId: string, workspaceId: string): Promise<AgentSessionRow[]> {
    const map = this.sessions.get(this.key(ownerUserId, workspaceId));
    if (!map) return [];
    return [...map.values()]
      .map((r) => ({ ...r }))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
  }

  async getSession(ownerUserId: string, workspaceId: string, sessionId: string): Promise<AgentSessionRow | null> {
    const row = this.sessions.get(this.key(ownerUserId, workspaceId))?.get(sessionId);
    return row ? { ...row } : null;
  }

  async insertSession(row: AgentSessionRow): Promise<void> {
    const k = this.key(row.ownerUserId, row.workspaceId);
    let map = this.sessions.get(k);
    if (!map) {
      map = new Map();
      this.sessions.set(k, map);
    }
    if (map.has(row.id)) throw new Error(`Duplicate session ${row.id}`);
    map.set(row.id, { ...row });
  }

  async insertSessionsIgnore(rows: AgentSessionRow[]): Promise<void> {
    for (const row of rows) {
      const k = this.key(row.ownerUserId, row.workspaceId);
      let map = this.sessions.get(k);
      if (!map) {
        map = new Map();
        this.sessions.set(k, map);
      }
      if (!map.has(row.id)) map.set(row.id, { ...row });
    }
  }

  async updateSession(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
    patch: Partial<Pick<AgentSessionRow, "name" | "messageCount" | "hasCosBody" | "updatedAt">>,
  ): Promise<void> {
    const map = this.sessions.get(this.key(ownerUserId, workspaceId));
    const existing = map?.get(sessionId);
    if (!existing) return;
    map!.set(sessionId, { ...existing, ...patch });
  }

  async deleteSession(ownerUserId: string, workspaceId: string, sessionId: string): Promise<void> {
    this.sessions.get(this.key(ownerUserId, workspaceId))?.delete(sessionId);
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    for (const [k, row] of this.workspaces.entries()) {
      if (row.workspaceId === workspaceId) this.workspaces.delete(k);
    }
    for (const k of [...this.sessions.keys()]) {
      if (k.endsWith(`\0${workspaceId}`)) this.sessions.delete(k);
    }
  }

  async getSessionNamesByIds(ownerUserId: string, sessionIds: string[]): Promise<Map<string, string>> {
    const wanted = new Set(sessionIds);
    const out = new Map<string, string>();
    for (const map of this.sessions.values()) {
      for (const row of map.values()) {
        if (row.ownerUserId === ownerUserId && wanted.has(row.id) && row.name) {
          out.set(row.id, row.name);
        }
      }
    }
    return out;
  }
}

const poolDirectories = new WeakMap<Pool, MysqlAgentSessionDirectory>();

export function getMysqlAgentSessionDirectory(pool: Pool): MysqlAgentSessionDirectory {
  let dir = poolDirectories.get(pool);
  if (!dir) {
    dir = new MysqlAgentSessionDirectory(pool);
    poolDirectories.set(pool, dir);
  }
  return dir;
}

/**
 * Seed a brand-new workspace with its initial "新对话" row in MySQL so opening
 * the workspace immediately serves its session list with 0 COS round-trips.
 */
export async function seedWorkspaceDefaultSession(
  directory: AgentSessionDirectory,
  ownerUserId: string,
  workspaceId: string,
): Promise<AgentSessionMeta> {
  const owner = assertHistoryId(ownerUserId, "owner");
  const wsId = assertHistoryId(workspaceId, "workspace");
  return directory.withWorkspaceLock(owner, wsId, async () => {
    const existingWs = await directory.getWorkspace(owner, wsId);
    const existingSessions = await directory.listSessions(owner, wsId);
    if (existingWs?.cosImported && existingSessions.length > 0) {
      return toMeta(existingSessions[0]);
    }
    const ts = nowIso();
    const defaultId = nanoid();
    const row: AgentSessionRow = {
      ownerUserId: owner,
      workspaceId: wsId,
      id: defaultId,
      name: "新对话",
      messageCount: 0,
      hasCosBody: false,
      sortOrder: 0,
      createdAt: ts,
      updatedAt: ts,
    };
    await directory.insertSessionsIgnore([row]);
    await directory.upsertWorkspace({
      ownerUserId: owner,
      workspaceId: wsId,
      activeSessionId: existingWs?.activeSessionId || defaultId,
      cosImported: true,
      createdAt: existingWs?.createdAt ?? ts,
      updatedAt: ts,
    });
    return toMeta(row);
  });
}

export interface MysqlBackedAgentHistoryStore extends AgentHistoryStore {
  getSessionNamesByIds(ownerUserId: string, sessionIds: string[]): Promise<Map<string, string>>;
}

export function createMysqlAgentHistoryStore(options: {
  directory: AgentSessionDirectory;
  cosStore: CosSessionBodyStore;
}): MysqlBackedAgentHistoryStore {
  const { directory, cosStore } = options;

  async function ensureWorkspaceLocked(
    owner: string,
    wsId: string,
    createDefault: boolean,
  ): Promise<{ activeSessionId: string; rows: AgentSessionRow[] }> {
    let ws = await directory.getWorkspace(owner, wsId);
    let rows = await directory.listSessions(owner, wsId);

    if (!ws || !ws.cosImported) {
      const legacy = await cosStore.readLegacyIndex(owner, wsId);
      const ts = nowIso();
      if (legacy && legacy.sessions.length > 0) {
        const importedRows: AgentSessionRow[] = legacy.sessions.map((session, idx) => ({
          ownerUserId: owner,
          workspaceId: wsId,
          id: session.id,
          name: session.name,
          messageCount: session.messageCount,
          hasCosBody: true,
          sortOrder: idx,
          createdAt: session.createdAt || ts,
          updatedAt: session.updatedAt || session.createdAt || ts,
        }));
        await directory.insertSessionsIgnore(importedRows);
        rows = await directory.listSessions(owner, wsId);
        const activeId = rows.some((r) => r.id === legacy.activeSessionId)
          ? legacy.activeSessionId
          : (rows[0]?.id ?? "");
        ws = {
          ownerUserId: owner,
          workspaceId: wsId,
          activeSessionId: activeId,
          cosImported: true,
          createdAt: ws?.createdAt ?? ts,
          updatedAt: ts,
        };
        await directory.upsertWorkspace(ws);
      } else {
        ws = {
          ownerUserId: owner,
          workspaceId: wsId,
          activeSessionId: ws?.activeSessionId ?? (rows[0]?.id ?? ""),
          cosImported: true,
          createdAt: ws?.createdAt ?? ts,
          updatedAt: ts,
        };
        await directory.upsertWorkspace(ws);
      }
    }

    if (createDefault && rows.length === 0) {
      const ts = nowIso();
      const created: AgentSessionRow = {
        ownerUserId: owner,
        workspaceId: wsId,
        id: nanoid(),
        name: "新对话",
        messageCount: 0,
        hasCosBody: false,
        sortOrder: 0,
        createdAt: ts,
        updatedAt: ts,
      };
      await directory.insertSession(created);
      await directory.updateActiveSession(owner, wsId, created.id, ts);
      rows = [created];
      ws = { ...ws, activeSessionId: created.id, updatedAt: ts };
    } else if (rows.length > 0 && !rows.some((r) => r.id === ws!.activeSessionId)) {
      const nextActive = rows[0].id;
      await directory.updateActiveSession(owner, wsId, nextActive, nowIso());
      ws = { ...ws!, activeSessionId: nextActive };
    }

    return { activeSessionId: ws.activeSessionId, rows };
  }

  async function ensureWorkspace(
    ownerUserId: string,
    workspaceId: string,
    createDefault: boolean,
  ): Promise<{ activeSessionId: string; rows: AgentSessionRow[] }> {
    const owner = assertHistoryId(ownerUserId, "owner");
    const wsId = assertHistoryId(workspaceId, "workspace");

    // Fast path: workspace already imported in MySQL -> zero COS reads and no lock needed.
    const ws = await directory.getWorkspace(owner, wsId);
    if (ws && ws.cosImported) {
      const rows = await directory.listSessions(owner, wsId);
      if (!createDefault) {
        return { activeSessionId: ws.activeSessionId, rows };
      }
      if (rows.length > 0 && rows.some((r) => r.id === ws.activeSessionId)) {
        return { activeSessionId: ws.activeSessionId, rows };
      }
    }

    return directory.withWorkspaceLock(owner, wsId, () => ensureWorkspaceLocked(owner, wsId, createDefault));
  }

  function toIndex(activeSessionId: string, rows: AgentSessionRow[]): AgentHistoryIndex {
    return {
      version: 1,
      sessions: rows.map(toMeta),
      activeSessionId,
    };
  }

  return {
    indexKey: cosStore.indexKey,
    sessionKey: cosStore.sessionKey,

    async getSessionNamesByIds(ownerUserId: string, sessionIds: string[]) {
      const owner = assertHistoryId(ownerUserId, "owner");
      return directory.getSessionNamesByIds(owner, sessionIds);
    },

    async listSessions(ownerUserId: string, workspaceId: string) {
      const { activeSessionId, rows } = await ensureWorkspace(ownerUserId, workspaceId, true);
      const index = toIndex(activeSessionId, rows);
      return {
        sessions: index.sessions,
        activeSessionId: index.activeSessionId,
        migratable: indexIsMigratable(index),
      };
    },

    async peekSessions(ownerUserId: string, workspaceId: string) {
      const { rows } = await ensureWorkspace(ownerUserId, workspaceId, false);
      return rows.map(toMeta);
    },

    async createSession(ownerUserId: string, workspaceId: string, name?: string) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      return directory.withWorkspaceLock(owner, wsId, async () => {
        const { rows } = await ensureWorkspaceLocked(owner, wsId, false);
        const metas = rows.map(toMeta);
        const ts = nowIso();
        const nextOrder = rows.reduce((max, r) => Math.max(max, r.sortOrder), -1) + 1;
        const created: AgentSessionRow = {
          ownerUserId: owner,
          workspaceId: wsId,
          id: nanoid(),
          name: trimAgentSessionName(name, nextAgentName(metas)),
          messageCount: 0,
          hasCosBody: false,
          sortOrder: nextOrder,
          createdAt: ts,
          updatedAt: ts,
        };
        await directory.insertSession(created);
        await directory.updateActiveSession(owner, wsId, created.id, ts);
        const nextRows = [...rows, created];
        return {
          session: toMeta(created),
          sessions: nextRows.map(toMeta),
          activeSessionId: created.id,
        };
      });
    },

    async renameSession(ownerUserId: string, workspaceId: string, sessionId: string, name: string) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      const id = assertHistoryId(sessionId, "session");
      const trimmed = trimAgentSessionName(name, "");
      if (!trimmed) throw new AgentHistoryRequestError("Session name is required");

      return directory.withWorkspaceLock(owner, wsId, async () => {
        const { activeSessionId, rows } = await ensureWorkspaceLocked(owner, wsId, true);
        const target = rows.find((r) => r.id === id);
        if (!target) throw new AgentHistoryRequestError("Session not found");
        const ts = nowIso();
        await directory.updateSession(owner, wsId, id, { name: trimmed, updatedAt: ts });
        const nextRows = rows.map((r) => (r.id === id ? { ...r, name: trimmed, updatedAt: ts } : r));
        return { sessions: nextRows.map(toMeta), activeSessionId };
      });
    },

    async deleteSession(ownerUserId: string, workspaceId: string, sessionId: string) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      const id = assertHistoryId(sessionId, "session");

      return directory.withWorkspaceLock(owner, wsId, async () => {
        const { activeSessionId, rows } = await ensureWorkspaceLocked(owner, wsId, true);
        if (rows.length <= 1) throw new AgentHistoryRequestError("Keep at least one session");
        const target = rows.find((r) => r.id === id);
        if (!target) throw new AgentHistoryRequestError("Session not found");

        await directory.deleteSession(owner, wsId, id);
        const remaining = rows.filter((r) => r.id !== id);
        const nextActive = activeSessionId === id ? remaining[0].id : activeSessionId;
        if (nextActive !== activeSessionId) {
          await directory.updateActiveSession(owner, wsId, nextActive, nowIso());
        }
        if (target.hasCosBody) {
          await cosStore.deleteSessionBody(owner, wsId, id);
        }
        return { sessions: remaining.map(toMeta), activeSessionId: nextActive };
      });
    },

    async setActiveSession(ownerUserId: string, workspaceId: string, sessionId: string) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      const id = assertHistoryId(sessionId, "session");

      return directory.withWorkspaceLock(owner, wsId, async () => {
        const { rows } = await ensureWorkspaceLocked(owner, wsId, true);
        if (!rows.some((r) => r.id === id)) throw new AgentHistoryRequestError("Session not found");
        await directory.updateActiveSession(owner, wsId, id, nowIso());
        return { sessions: rows.map(toMeta), activeSessionId: id };
      });
    },

    async getSession(ownerUserId: string, workspaceId: string, sessionId: string) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      const id = assertHistoryId(sessionId, "session");

      const { rows } = await ensureWorkspace(owner, wsId, true);
      const row = rows.find((r) => r.id === id);
      if (!row) throw new AgentHistoryRequestError("Session not found");
      const meta = toMeta(row);
      if (!row.hasCosBody) {
        return { session: meta, messages: [], etag: null };
      }
      const { record, etag } = await cosStore.readSessionBody(owner, wsId, id);
      const session: AgentSessionMeta = record
        ? {
            ...record.session,
            id: meta.id,
            name: meta.name,
            updatedAt: meta.updatedAt > record.session.updatedAt ? meta.updatedAt : record.session.updatedAt,
            messageCount: Math.max(meta.messageCount, record.session.messageCount),
          }
        : meta;
      return {
        session,
        messages: record?.messages ?? [],
        etag,
        ...(record?.opencode ? { opencode: record.opencode } : {}),
      };
    },

    async sessionExists(ownerUserId: string, workspaceId: string, sessionId: string) {
      if (!HISTORY_ID_RE.test(sessionId)) return false;
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      const ws = await directory.getWorkspace(owner, wsId);
      if (ws && ws.cosImported) {
        return (await directory.getSession(owner, wsId, sessionId)) !== null;
      }
      const { rows } = await ensureWorkspace(owner, wsId, false);
      return rows.some((r) => r.id === sessionId);
    },

    async putSessionMessages(
      ownerUserId: string,
      workspaceId: string,
      sessionId: string,
      messages: UIMessage[],
      putOptions?: { etag?: string | null; replace?: boolean },
    ) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      const id = assertHistoryId(sessionId, "session");

      const { rows } = await ensureWorkspace(owner, wsId, true);
      const row = rows.find((r) => r.id === id);
      if (!row) throw new AgentHistoryRequestError("Session not found");

      const { record, etag } = await cosStore.writeSessionMessagesDirect(
        owner,
        wsId,
        toMeta(row),
        messages,
        putOptions,
      );
      await directory.updateSession(owner, wsId, id, {
        hasCosBody: true,
        messageCount: record.messages.length,
        updatedAt: record.session.updatedAt,
      });
      return { session: { ...record.session, name: row.name }, messages: record.messages, etag };
    },

    async putOpenCodeSnapshot(
      ownerUserId: string,
      workspaceId: string,
      sessionId: string,
      snapshot: OpenCodeTranscriptSnapshot,
    ) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");
      const id = assertHistoryId(sessionId, "session");
      const parsed = parseOpenCodeSnapshot(snapshot);
      if (!parsed) throw new AgentHistoryRequestError("Invalid OpenCode snapshot");

      const { rows } = await ensureWorkspace(owner, wsId, false);
      const row = rows.find((r) => r.id === id);
      if (!row) throw new AgentHistoryRequestError("Session not found");

      const { mergedSnapshot, messageCount } = await cosStore.writeOpenCodeSnapshotDirect(
        owner,
        wsId,
        toMeta(row),
        parsed,
      );
      await directory.updateSession(owner, wsId, id, {
        hasCosBody: true,
        messageCount: Math.max(row.messageCount, messageCount),
        updatedAt: mergedSnapshot.syncedAt,
      });
    },

    async migrateIfEmpty(ownerUserId: string, workspaceId: string, incoming) {
      const owner = assertHistoryId(ownerUserId, "owner");
      const wsId = assertHistoryId(workspaceId, "workspace");

      return directory.withWorkspaceLock(owner, wsId, async () => {
        const current = await ensureWorkspaceLocked(owner, wsId, false);
        const existingIndex = toIndex(current.activeSessionId, current.rows);
        if (current.rows.length > 0 && !indexIsMigratable(existingIndex)) {
          return {
            migrated: false,
            sessions: existingIndex.sessions,
            activeSessionId: existingIndex.activeSessionId,
          };
        }

        const prepared = incoming.sessions
          .filter((session) => HISTORY_ID_RE.test(session.id))
          .map((session) => {
            const createdAt = session.createdAt || nowIso();
            const messages = stripFilePartsForStorage(sanitizeStoredMessages(session.messages ?? []));
            const meta: AgentSessionMeta = {
              id: session.id,
              name: trimAgentSessionName(session.name, "新对话"),
              createdAt,
              updatedAt: nowIso(),
              messageCount: messages.length,
            };
            return { meta, messages };
          });

        if (prepared.length === 0) {
          const ensured = await ensureWorkspaceLocked(owner, wsId, true);
          return {
            migrated: false,
            sessions: ensured.rows.map(toMeta),
            activeSessionId: ensured.activeSessionId,
          };
        }

        let changed = false;
        const known = new Map(current.rows.map((r) => [r.id, r]));
        let nextOrder = current.rows.reduce((max, r) => Math.max(max, r.sortOrder), -1) + 1;

        for (const item of prepared) {
          if (item.messages.length === 0) continue;
          const existing = known.get(item.meta.id);
          if (existing && existing.messageCount > 0) continue;
          await cosStore.writeSessionMessagesDirect(owner, wsId, item.meta, item.messages, { replace: true });
          if (existing) {
            await directory.updateSession(owner, wsId, item.meta.id, {
              name: item.meta.name,
              messageCount: item.meta.messageCount,
              hasCosBody: true,
              updatedAt: item.meta.updatedAt,
            });
          } else {
            await directory.insertSession({
              ownerUserId: owner,
              workspaceId: wsId,
              id: item.meta.id,
              name: item.meta.name,
              messageCount: item.meta.messageCount,
              hasCosBody: true,
              sortOrder: nextOrder++,
              createdAt: item.meta.createdAt,
              updatedAt: item.meta.updatedAt,
            });
          }
          changed = true;
        }

        const latestRows = await directory.listSessions(owner, wsId);
        if (latestRows.length === 0) {
          const ensured = await ensureWorkspaceLocked(owner, wsId, true);
          return {
            migrated: false,
            sessions: ensured.rows.map(toMeta),
            activeSessionId: ensured.activeSessionId,
          };
        }

        let nextActive = current.activeSessionId;
        if (changed && incoming.activeSessionId && latestRows.some((r) => r.id === incoming.activeSessionId)) {
          nextActive = incoming.activeSessionId;
        }
        if (!latestRows.some((r) => r.id === nextActive)) {
          nextActive = latestRows[0].id;
        }
        if (nextActive !== current.activeSessionId) {
          await directory.updateActiveSession(owner, wsId, nextActive, nowIso());
        }

        return {
          migrated: changed,
          sessions: latestRows.map(toMeta),
          activeSessionId: nextActive,
        };
      });
    },
  };
}

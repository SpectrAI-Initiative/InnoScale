import { nanoid } from "nanoid";
import type { UIMessage } from "ai";
import { mergeMessageLists, sanitizeStoredMessages } from "@/lib/agent/sanitize-agent-messages";
import { stripFilePartsForStorage } from "@/lib/ai/message-attachments";
import { getPool } from "@/lib/db";
import {
  CosPreconditionError,
  deleteObject,
  getObject,
  putObject,
  type CosObject,
} from "./cos-client";
import { requireCosConfig, type CosConfig } from "./cos-config";
import {
  AgentHistoryRequestError,
  assertHistoryId,
  HISTORY_ID_RE,
  historyOwnerId,
  indexIsMigratable,
  isAgentHistoryRequestError,
  nextAgentName,
  parseOpenCodeSnapshot,
  trimAgentSessionName,
  type AgentHistoryIndex,
  type AgentHistoryStore,
  type AgentSessionMeta,
  type AgentSessionRecord,
  type CosSessionBodyStore,
  type OpenCodeTranscriptSnapshot,
} from "./agent-history-types";
import {
  createMysqlAgentHistoryStore,
  getMysqlAgentSessionDirectory,
} from "./mysql-agent-sessions";

export {
  AgentHistoryRequestError,
  assertHistoryId,
  HISTORY_ID_RE,
  historyOwnerId,
  indexIsMigratable,
  isAgentHistoryRequestError,
  nextAgentName,
  parseOpenCodeSnapshot,
  type AgentHistoryIndex,
  type AgentHistoryStore,
  type AgentSessionMeta,
  type AgentSessionRecord,
  type OpenCodeTranscriptSnapshot,
};

const INDEX_RETRIES = 8;

export type CosOps = {
  getObject: typeof getObject;
  putObject: typeof putObject;
  deleteObject: typeof deleteObject;
};

const defaultCos: CosOps = { getObject, putObject, deleteObject };
// Tencent Cloud COS ignores conditional PUT headers (If-None-Match / If-Match),
// so serialize per-workspace index mutations at module scope so concurrent
// HTTP requests (which each construct a store via getAgentHistoryStore) never
// overwrite index.json with a stale list.
const workspaceIndexLocks = new Map<string, Promise<unknown>>();

const trimName = trimAgentSessionName;

function nowIso(): string {
  return new Date().toISOString();
}

function emptyIndex(): AgentHistoryIndex {
  return { version: 1, sessions: [], activeSessionId: "" };
}

function parseIndex(body: string | null): AgentHistoryIndex | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as AgentHistoryIndex;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.sessions)) return null;
    const sessions = parsed.sessions.filter(
      (session): session is AgentSessionMeta =>
        Boolean(session)
        && HISTORY_ID_RE.test(session.id)
        && typeof session.name === "string"
        && typeof session.createdAt === "string",
    ).map((session) => ({
      id: session.id,
      name: session.name,
      createdAt: session.createdAt,
      updatedAt: typeof session.updatedAt === "string" ? session.updatedAt : session.createdAt,
      messageCount: Number.isFinite(session.messageCount) ? session.messageCount : 0,
    }));
    const active = sessions.some((session) => session.id === parsed.activeSessionId)
      ? parsed.activeSessionId
      : (sessions[0]?.id ?? "");
    return { version: 1, sessions, activeSessionId: active };
  } catch {
    return null;
  }
}

function parseRecord(body: string | null): AgentSessionRecord | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as AgentSessionRecord;
    if (!parsed || parsed.version !== 1 || !parsed.session || !HISTORY_ID_RE.test(parsed.session.id)) {
      return null;
    }
    const opencode = parseOpenCodeSnapshot(parsed.opencode);
    return {
      version: 1,
      session: {
        id: parsed.session.id,
        name: typeof parsed.session.name === "string" ? parsed.session.name : "新对话",
        createdAt: parsed.session.createdAt || nowIso(),
        updatedAt: parsed.session.updatedAt || parsed.session.createdAt || nowIso(),
        messageCount: Number.isFinite(parsed.session.messageCount)
          ? parsed.session.messageCount
          : 0,
      },
      messages: sanitizeStoredMessages(parsed.messages),
      ...(opencode ? { opencode } : {}),
    };
  } catch {
    return null;
  }
}

function openCodeMessageId(item: unknown): string | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const obj = item as Record<string, unknown>;
  const info = obj.info && typeof obj.info === "object" && !Array.isArray(obj.info)
    ? (obj.info as Record<string, unknown>)
    : null;
  const candidate = obj.id ?? obj.messageID ?? info?.id ?? info?.messageID;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

function mergeOpenCodeMessages(existing: unknown[], incoming: unknown[]): unknown[] {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;

  const incomingIds = new Set<string>();
  const incomingSerialized = new Set<string>();
  for (const item of incoming) {
    const id = openCodeMessageId(item);
    if (id) incomingIds.add(id);
    else incomingSerialized.add(JSON.stringify(item));
  }

  const retained = existing.filter((item) => {
    const id = openCodeMessageId(item);
    if (id) return !incomingIds.has(id);
    return !incomingSerialized.has(JSON.stringify(item));
  });
  return [...retained, ...incoming];
}

export function createAgentHistoryStore(options: {
  config: CosConfig;
  cos?: CosOps;
}) {
  const config = options.config;
  const cos = options.cos ?? defaultCos;

  async function withIndexLock<T>(
    ownerUserId: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const owner = assertHistoryId(ownerUserId, "owner");
    const workspace = assertHistoryId(workspaceId, "workspace");
    const lockKey = `${config.bucket}:${config.keyPrefix}:${owner}:${workspace}`;
    const previous = workspaceIndexLocks.get(lockKey) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    workspaceIndexLocks.set(lockKey, settled);
    try {
      return await run;
    } finally {
      if (workspaceIndexLocks.get(lockKey) === settled) workspaceIndexLocks.delete(lockKey);
    }
  }

  const objectPrefix = (ownerUserId: string, workspaceId: string) =>
    `${config.keyPrefix}/${assertHistoryId(ownerUserId, "owner")}/${assertHistoryId(workspaceId, "workspace")}`;

  const indexKey = (ownerUserId: string, workspaceId: string) =>
    `${objectPrefix(ownerUserId, workspaceId)}/index.json`;

  const sessionKey = (ownerUserId: string, workspaceId: string, sessionId: string) =>
    `${objectPrefix(ownerUserId, workspaceId)}/sessions/${assertHistoryId(sessionId, "session")}.json`;

  async function readObject(key: string): Promise<CosObject | null> {
    return cos.getObject(config, key);
  }

  async function writeObject(
    key: string,
    body: string,
    options?: { ifMatch?: string | null; ifNoneMatch?: string },
  ): Promise<string | null> {
    return cos.putObject(config, key, body, options);
  }

  async function readIndex(
    ownerUserId: string,
    workspaceId: string,
  ): Promise<{ index: AgentHistoryIndex | null; etag: string | null }> {
    const object = await readObject(indexKey(ownerUserId, workspaceId));
    if (!object) return { index: null, etag: null };
    return { index: parseIndex(object.body), etag: object.etag };
  }

  async function writeIndex(
    ownerUserId: string,
    workspaceId: string,
    index: AgentHistoryIndex,
    etag: string | null,
  ): Promise<string | null> {
    const body = JSON.stringify(index);
    if (etag) {
      return writeObject(indexKey(ownerUserId, workspaceId), body, { ifMatch: etag });
    }
    return writeObject(indexKey(ownerUserId, workspaceId), body, { ifNoneMatch: "*" });
  }

  async function mutateIndex<T>(
    ownerUserId: string,
    workspaceId: string,
    mutate: (index: AgentHistoryIndex) => Promise<T> | T,
  ): Promise<{ index: AgentHistoryIndex; result: T }> {
    return withIndexLock(ownerUserId, workspaceId, async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < INDEX_RETRIES; attempt += 1) {
        const { index: loaded, etag } = await readIndex(ownerUserId, workspaceId);
        const index = loaded ?? emptyIndex();
        const result = await mutate(index);
        if (index.sessions.length === 0) {
          const created = makeSessionMeta(nanoid(), "新对话");
          index.sessions = [created];
          index.activeSessionId = created.id;
          await writeSessionRecord(ownerUserId, workspaceId, {
            version: 1,
            session: created,
            messages: [],
          }, null);
        }
        if (!index.sessions.some((session) => session.id === index.activeSessionId)) {
          index.activeSessionId = index.sessions[0].id;
        }
        try {
          await writeIndex(ownerUserId, workspaceId, index, etag);
          return { index, result };
        } catch (error) {
          if (error instanceof CosPreconditionError) {
            lastError = error;
            continue;
          }
          throw error;
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error("Failed to update agent session index");
    });
  }

  function makeSessionMeta(id: string, name: string, createdAt = nowIso()): AgentSessionMeta {
    return {
      id,
      name,
      createdAt,
      updatedAt: createdAt,
      messageCount: 0,
    };
  }

  async function writeSessionRecord(
    ownerUserId: string,
    workspaceId: string,
    record: AgentSessionRecord,
    etag: string | null,
    options?: { replace?: boolean },
  ): Promise<{ record: AgentSessionRecord; etag: string | null }> {
    const sanitized: AgentSessionRecord = {
      version: 1,
      session: {
        ...record.session,
        messageCount: record.messages.length,
        updatedAt: nowIso(),
      },
      messages: stripFilePartsForStorage(sanitizeStoredMessages(record.messages)),
      ...(record.opencode ? { opencode: record.opencode } : {}),
    };
    sanitized.session.messageCount = sanitized.messages.length;
    const body = JSON.stringify(sanitized);
    const key = sessionKey(ownerUserId, workspaceId, record.session.id);
    try {
      const nextEtag = etag
        ? await writeObject(key, body, { ifMatch: etag })
        : await writeObject(key, body, { ifNoneMatch: "*" });
      return { record: sanitized, etag: nextEtag };
    } catch (error) {
      if (!(error instanceof CosPreconditionError)) throw error;
      const current = await readObject(key);
      if (!current) {
        const nextEtag = await writeObject(key, body);
        return { record: sanitized, etag: nextEtag };
      }
      const existing = parseRecord(current.body);
      const mergedMessages = options?.replace
        ? sanitized.messages
        : mergeMessageLists(existing?.messages ?? [], sanitized.messages);
      const opencode = sanitized.opencode ?? existing?.opencode;
      const merged: AgentSessionRecord = {
        version: 1,
        session: {
          ...(existing?.session ?? sanitized.session),
          name: sanitized.session.name || existing?.session.name || "新对话",
          messageCount: mergedMessages.length,
          updatedAt: nowIso(),
        },
        messages: mergedMessages,
        ...(opencode ? { opencode } : {}),
      };
      const nextEtag = await writeObject(key, JSON.stringify(merged), {
        ifMatch: current.etag,
      });
      return { record: merged, etag: nextEtag };
    }
  }

  async function readSessionRecord(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
  ): Promise<{ record: AgentSessionRecord | null; etag: string | null }> {
    const object = await readObject(sessionKey(ownerUserId, workspaceId, sessionId));
    if (!object) return { record: null, etag: null };
    return { record: parseRecord(object.body), etag: object.etag };
  }

  async function ensureDefault(
    ownerUserId: string,
    workspaceId: string,
  ): Promise<AgentHistoryIndex> {
    const { index } = await readIndex(ownerUserId, workspaceId);
    if (index && index.sessions.length > 0 && index.sessions.some((s) => s.id === index.activeSessionId)) {
      return index;
    }
    const { index: created } = await mutateIndex(ownerUserId, workspaceId, (current) => current);
    return created;
  }

  return {
    indexKey,
    sessionKey,
    async readLegacyIndex(ownerUserId: string, workspaceId: string): Promise<AgentHistoryIndex | null> {
      const { index } = await readIndex(ownerUserId, workspaceId);
      return index;
    },
    readSessionBody: readSessionRecord,
    async writeSessionMessagesDirect(
      ownerUserId: string,
      workspaceId: string,
      meta: AgentSessionMeta,
      messages: UIMessage[],
      putOptions?: { etag?: string | null; replace?: boolean },
    ) {
      const id = assertHistoryId(meta.id, "session");
      const sanitized = stripFilePartsForStorage(sanitizeStoredMessages(messages));
      const { record: current, etag: currentEtag } = await readSessionRecord(ownerUserId, workspaceId, id);
      return writeSessionRecord(
        ownerUserId,
        workspaceId,
        {
          version: 1,
          session: current?.session ?? meta,
          messages: sanitized,
          ...(current?.opencode ? { opencode: current.opencode } : {}),
        },
        putOptions?.etag ?? currentEtag,
        { replace: putOptions?.replace },
      );
    },
    async writeOpenCodeSnapshotDirect(
      ownerUserId: string,
      workspaceId: string,
      meta: AgentSessionMeta,
      snapshot: OpenCodeTranscriptSnapshot,
    ) {
      const id = assertHistoryId(meta.id, "session");
      const parsed = parseOpenCodeSnapshot(snapshot);
      if (!parsed) throw new AgentHistoryRequestError("Invalid OpenCode snapshot");
      const key = sessionKey(ownerUserId, workspaceId, id);
      let written = false;
      let mergedSnapshot: OpenCodeTranscriptSnapshot = parsed;
      let messageCount = parsed.messages.length;
      for (let attempt = 0; attempt < INDEX_RETRIES; attempt += 1) {
        const current = await readObject(key);
        let messages: unknown[] = [];
        let sessionMeta: AgentSessionMeta = meta;
        let existingOpencode: OpenCodeTranscriptSnapshot | undefined;
        if (current) {
          try {
            const existing = JSON.parse(current.body) as Partial<AgentSessionRecord>;
            if (Array.isArray(existing.messages)) messages = existing.messages;
            if (existing.session && existing.session.id === id) {
              sessionMeta = { ...meta, ...existing.session, id };
            }
            existingOpencode = parseOpenCodeSnapshot(existing.opencode);
          } catch {
            messages = [];
          }
        }
        mergedSnapshot = {
          ...parsed,
          messages: mergeOpenCodeMessages(existingOpencode?.messages ?? [], parsed.messages),
        };
        messageCount = Math.max(messages.length, mergedSnapshot.messages.length);
        const body = JSON.stringify({
          version: 1,
          session: {
            ...sessionMeta,
            messageCount,
            updatedAt: mergedSnapshot.syncedAt,
          },
          messages,
          opencode: mergedSnapshot,
        });
        try {
          if (current?.etag) await writeObject(key, body, { ifMatch: current.etag });
          else await writeObject(key, body, { ifNoneMatch: "*" });
          written = true;
          break;
        } catch (error) {
          if (error instanceof CosPreconditionError) continue;
          throw error;
        }
      }
      if (!written) throw new Error("Failed to write OpenCode transcript snapshot");
      return { mergedSnapshot, messageCount };
    },
    async deleteSessionBody(ownerUserId: string, workspaceId: string, sessionId: string) {
      const id = assertHistoryId(sessionId, "session");
      await cos.deleteObject(config, sessionKey(ownerUserId, workspaceId, id));
    },
    async listSessions(ownerUserId: string, workspaceId: string) {
      const index = await ensureDefault(ownerUserId, workspaceId);
      return {
        sessions: index.sessions,
        activeSessionId: index.activeSessionId,
        migratable: indexIsMigratable(index),
      };
    },
    /**
     * Read-only session index lookup: never creates or rewrites the index.
     * Used by read paths such as billing attribution where a side effect is
     * unacceptable.
     */
    async peekSessions(ownerUserId: string, workspaceId: string): Promise<AgentSessionMeta[]> {
      const { index } = await readIndex(ownerUserId, workspaceId);
      return index?.sessions ?? [];
    },
    async createSession(ownerUserId: string, workspaceId: string, name?: string) {
      const created = makeSessionMeta(nanoid(), "pending");
      const { index } = await mutateIndex(ownerUserId, workspaceId, async (current) => {
        created.name = trimName(name, nextAgentName(current.sessions));
        current.sessions = [...current.sessions, created];
        current.activeSessionId = created.id;
        await writeSessionRecord(ownerUserId, workspaceId, {
          version: 1,
          session: created,
          messages: [],
        }, null);
      });
      const session = index.sessions.find((item) => item.id === created.id) ?? created;
      return { session, sessions: index.sessions, activeSessionId: index.activeSessionId };
    },
    async renameSession(
      ownerUserId: string,
      workspaceId: string,
      sessionId: string,
      name: string,
    ) {
      const id = assertHistoryId(sessionId, "session");
      const trimmed = trimName(name, "");
      if (!trimmed) throw new AgentHistoryRequestError("Session name is required");
      const { index } = await mutateIndex(ownerUserId, workspaceId, async (current) => {
        const session = current.sessions.find((item) => item.id === id);
        if (!session) throw new AgentHistoryRequestError("Session not found");
        session.name = trimmed;
        session.updatedAt = nowIso();
        const { record, etag } = await readSessionRecord(ownerUserId, workspaceId, id);
        if (record) {
          await writeSessionRecord(ownerUserId, workspaceId, {
            ...record,
            session: { ...record.session, name: trimmed },
          }, etag);
        }
      });
      return { sessions: index.sessions, activeSessionId: index.activeSessionId };
    },
    async deleteSession(ownerUserId: string, workspaceId: string, sessionId: string) {
      const id = assertHistoryId(sessionId, "session");
      const { index } = await mutateIndex(ownerUserId, workspaceId, async (current) => {
        if (current.sessions.length <= 1) {
          throw new AgentHistoryRequestError("Keep at least one session");
        }
        if (!current.sessions.some((item) => item.id === id)) {
          throw new AgentHistoryRequestError("Session not found");
        }
        current.sessions = current.sessions.filter((item) => item.id !== id);
        if (current.activeSessionId === id) {
          current.activeSessionId = current.sessions[0].id;
        }
        await cos.deleteObject(config, sessionKey(ownerUserId, workspaceId, id));
      });
      return { sessions: index.sessions, activeSessionId: index.activeSessionId };
    },
    async setActiveSession(ownerUserId: string, workspaceId: string, sessionId: string) {
      const id = assertHistoryId(sessionId, "session");
      const { index } = await mutateIndex(ownerUserId, workspaceId, (current) => {
        if (!current.sessions.some((item) => item.id === id)) {
          throw new AgentHistoryRequestError("Session not found");
        }
        current.activeSessionId = id;
      });
      return { sessions: index.sessions, activeSessionId: index.activeSessionId };
    },
    async getSession(ownerUserId: string, workspaceId: string, sessionId: string) {
      const id = assertHistoryId(sessionId, "session");
      const index = await ensureDefault(ownerUserId, workspaceId);
      const meta = index.sessions.find((item) => item.id === id);
      if (!meta) throw new AgentHistoryRequestError("Session not found");
      const { record, etag } = await readSessionRecord(ownerUserId, workspaceId, id);
      const session = record?.session ?? meta;
      const messages = record?.messages ?? [];
      return {
        session,
        messages,
        etag,
        ...(record?.opencode ? { opencode: record.opencode } : {}),
      };
    },
    /**
     * Read-only: unlike the other reads it neither creates the default session
     * nor rewrites the index, so another service can check a session without
     * touching Agent History.
     */
    async sessionExists(ownerUserId: string, workspaceId: string, sessionId: string) {
      if (!HISTORY_ID_RE.test(sessionId)) return false;
      const { index } = await readIndex(ownerUserId, workspaceId);
      return index?.sessions.some((session) => session.id === sessionId) ?? false;
    },
    async putSessionMessages(
      ownerUserId: string,
      workspaceId: string,
      sessionId: string,
      messages: UIMessage[],
      options?: { etag?: string | null; replace?: boolean },
    ) {
      const id = assertHistoryId(sessionId, "session");
      const index = await ensureDefault(ownerUserId, workspaceId);
      const meta = index.sessions.find((item) => item.id === id);
      if (!meta) throw new AgentHistoryRequestError("Session not found");
      const sanitized = stripFilePartsForStorage(sanitizeStoredMessages(messages));
      const { record: current, etag: currentEtag } = await readSessionRecord(
        ownerUserId,
        workspaceId,
        id,
      );
      const { record, etag } = await writeSessionRecord(
        ownerUserId,
        workspaceId,
        {
          version: 1,
          session: current?.session ?? meta,
          messages: sanitized,
          ...(current?.opencode ? { opencode: current.opencode } : {}),
        },
        options?.etag ?? currentEtag,
        { replace: options?.replace },
      );
      await mutateIndex(ownerUserId, workspaceId, (latest) => {
        const session = latest.sessions.find((item) => item.id === id);
        if (session) {
          session.messageCount = record.messages.length;
          session.updatedAt = record.session.updatedAt;
          session.name = record.session.name;
        }
      });
      return { session: record.session, messages: record.messages, etag };
    },
    /**
     * Writes an OpenCode transcript onto the product session object in COS.
     * UIMessage `messages` already stored for that session are left in place.
     * The session must already be in the workspace index (the rail created it).
     */
    async putOpenCodeSnapshot(
      ownerUserId: string,
      workspaceId: string,
      sessionId: string,
      snapshot: OpenCodeTranscriptSnapshot,
    ) {
      const id = assertHistoryId(sessionId, "session");
      const parsed = parseOpenCodeSnapshot(snapshot);
      if (!parsed) throw new AgentHistoryRequestError("Invalid OpenCode snapshot");
      const { index } = await readIndex(ownerUserId, workspaceId);
      const meta = index?.sessions.find((session) => session.id === id);
      if (!meta) throw new AgentHistoryRequestError("Session not found");

      const key = sessionKey(ownerUserId, workspaceId, id);
      let written = false;
      let mergedSnapshot: OpenCodeTranscriptSnapshot = parsed;
      for (let attempt = 0; attempt < INDEX_RETRIES; attempt += 1) {
        const current = await readObject(key);
        let messages: unknown[] = [];
        let sessionMeta: AgentSessionMeta = meta;
        let existingOpencode: OpenCodeTranscriptSnapshot | undefined;
        if (current) {
          try {
            const existing = JSON.parse(current.body) as Partial<AgentSessionRecord>;
            if (Array.isArray(existing.messages)) messages = existing.messages;
            if (existing.session && existing.session.id === id) {
              sessionMeta = { ...meta, ...existing.session, id };
            }
            existingOpencode = parseOpenCodeSnapshot(existing.opencode);
          } catch {
            messages = [];
          }
        }
        mergedSnapshot = {
          ...parsed,
          messages: mergeOpenCodeMessages(existingOpencode?.messages ?? [], parsed.messages),
        };
        const body = JSON.stringify({
          version: 1,
          session: {
            ...sessionMeta,
            messageCount: Math.max(messages.length, mergedSnapshot.messages.length),
            updatedAt: mergedSnapshot.syncedAt,
          },
          messages,
          opencode: mergedSnapshot,
        });
        try {
          if (current?.etag) await writeObject(key, body, { ifMatch: current.etag });
          else await writeObject(key, body, { ifNoneMatch: "*" });
          written = true;
          break;
        } catch (error) {
          if (error instanceof CosPreconditionError) continue;
          throw error;
        }
      }
      if (!written) throw new Error("Failed to write OpenCode transcript snapshot");

      await mutateIndex(ownerUserId, workspaceId, (latest) => {
        const session = latest.sessions.find((item) => item.id === id);
        if (!session) return;
        session.messageCount = Math.max(session.messageCount, mergedSnapshot.messages.length);
        session.updatedAt = mergedSnapshot.syncedAt;
      });
    },
    async migrateIfEmpty(
      ownerUserId: string,
      workspaceId: string,
      incoming: {
        sessions: Array<{
          id: string;
          name: string;
          createdAt?: string;
          messages?: UIMessage[];
        }>;
        activeSessionId?: string;
      },
    ) {
      const { index: existing } = await readIndex(ownerUserId, workspaceId);
      if (existing && !indexIsMigratable(existing)) {
        return {
          migrated: false,
          sessions: existing.sessions,
          activeSessionId: existing.activeSessionId,
        };
      }
      const prepared = incoming.sessions
        .filter((session) => HISTORY_ID_RE.test(session.id))
        .map((session) => {
          const createdAt = session.createdAt || nowIso();
          const messages = stripFilePartsForStorage(sanitizeStoredMessages(session.messages ?? []));
          const meta = makeSessionMeta(
            session.id,
            trimName(session.name, "新对话"),
            createdAt,
          );
          meta.messageCount = messages.length;
          meta.updatedAt = nowIso();
          return { meta, messages };
        });
      if (prepared.length === 0) {
        const index = await ensureDefault(ownerUserId, workspaceId);
        return { migrated: false, sessions: index.sessions, activeSessionId: index.activeSessionId };
      }
      // Merged, never replaced: a session with no messages yet is still a session (created in another
      // tab or browser, maybe already bound to a sandbox), and an upload from a stale browser cache must
      // not delete it. Only local sessions with messages are uploaded: added when the server lacks them,
      // or filling an empty server copy of the same id.
      let changed = false;
      await mutateIndex(ownerUserId, workspaceId, async (current) => {
        const known = new Map(current.sessions.map((session) => [session.id, session]));
        for (const item of prepared) {
          // An empty cached entry carries nothing to keep, and adding it back could revive a session
          // deleted elsewhere.
          if (item.messages.length === 0) continue;
          const existing = known.get(item.meta.id);
          if (existing && (existing.messageCount ?? 0) > 0) continue;
          if (existing) current.sessions = current.sessions.filter((session) => session.id !== item.meta.id);
          current.sessions.push(item.meta);
          changed = true;
          await writeSessionRecord(ownerUserId, workspaceId, {
            version: 1,
            session: item.meta,
            messages: item.messages,
          }, null, { replace: true });
        }
        const requested = incoming.activeSessionId;
        if (changed && current.sessions.some((session) => session.id === requested)) current.activeSessionId = requested!;
        if (!current.sessions.some((session) => session.id === current.activeSessionId)) {
          current.activeSessionId = current.sessions[0]?.id ?? "";
        }
      });
      const { index } = await readIndex(ownerUserId, workspaceId);
      const latest = index ?? emptyIndex();
      return { migrated: changed, sessions: latest.sessions, activeSessionId: latest.activeSessionId };
    },
  };
}

export function getAgentHistoryStore(): AgentHistoryStore {
  const cosStore: CosSessionBodyStore & AgentHistoryStore = createAgentHistoryStore({
    config: requireCosConfig(),
  });
  if (process.env.AGENT_SESSIONS_MYSQL !== "0" && process.env.DATABASE_URL?.trim()) {
    return createMysqlAgentHistoryStore({
      directory: getMysqlAgentSessionDirectory(getPool()),
      cosStore,
    });
  }
  return cosStore;
}

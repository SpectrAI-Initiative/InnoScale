import type { UIMessage } from "ai";
import { MAX_STORED_AGENT_SESSION_NAME } from "@/lib/agent/session-title";

export const HISTORY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const ANONYMOUS_OWNER = "anonymous";

export type AgentSessionMeta = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
};

export type AgentHistoryIndex = {
  version: 1;
  sessions: AgentSessionMeta[];
  activeSessionId: string;
};

/**
 * OpenCode message list copied into COS before the sandbox disappears.
 * `messages` are the runtime's own objects (each tagged with `opencodeSessionId`
 * when the payload is an object). Old UIMessage history stays on `messages`
 * of the session record and is not rewritten into this shape.
 */
export type OpenCodeTranscriptSnapshot = {
  version: 1;
  format: "opencode";
  syncedAt: string;
  messages: unknown[];
  /** Set when a later page or runtime session was not fetched. */
  truncated?: boolean;
};

export type AgentSessionRecord = {
  version: 1;
  session: AgentSessionMeta;
  messages: UIMessage[];
  opencode?: OpenCodeTranscriptSnapshot;
};

export class AgentHistoryRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentHistoryRequestError";
  }
}

export function isAgentHistoryRequestError(error: unknown): error is AgentHistoryRequestError {
  return error instanceof AgentHistoryRequestError;
}

export function historyOwnerId(workspace: { ownerUserId: string | null }): string {
  const owner = workspace.ownerUserId?.trim() ?? "";
  return owner || ANONYMOUS_OWNER;
}

export function assertHistoryId(value: string, label: string): string {
  if (!HISTORY_ID_RE.test(value)) {
    throw new AgentHistoryRequestError(`Invalid ${label}`);
  }
  return value;
}

export function trimAgentSessionName(name: string | undefined, fallback: string): string {
  const trimmed = name?.trim() ?? "";
  if (!trimmed) return fallback;
  return trimmed.slice(0, MAX_STORED_AGENT_SESSION_NAME);
}

export function nextAgentName(sessions: AgentSessionMeta[]): string {
  // 2026-12-17：用户期望「从 1 开始按顺序排」，不再延续历史最大编号。
  // 旧算法取 max(新对话N)+1，历史里有过「新对话11」时新建会从 12/13 起，
  // 看起来像跳号。改为收集已占用编号，从 1 起找第一个空位。
  // 兼容历史：无编号的「新对话」占用 1 号位；「任务N」也计入占用以免重名。
  const used = new Set<number>();
  let hasBase = false;
  for (const session of sessions) {
    const trimmed = session.name.trim();
    if (trimmed === "新对话") {
      hasBase = true;
      continue;
    }
    const match = trimmed.match(/^新对话(\d+)$/);
    if (match) used.add(Number.parseInt(match[1], 10));
    const legacy = trimmed.match(/^任务(\d+)$/);
    if (legacy) used.add(Number.parseInt(legacy[1], 10));
  }
  let n = 1;
  while (used.has(n)) n += 1;
  // 列表里完全没有默认名会话时，用无编号的「新对话」作为第一个。
  if (!hasBase && used.size === 0) return "新对话";
  return `新对话${n}`;
}

export function indexIsMigratable(index: AgentHistoryIndex | null): boolean {
  if (!index || index.sessions.length === 0) return true;
  return index.sessions.every((session) => (session.messageCount ?? 0) === 0);
}

export function parseOpenCodeSnapshot(value: unknown): OpenCodeTranscriptSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const snapshot = value as Partial<OpenCodeTranscriptSnapshot>;
  if (snapshot.version !== 1 || snapshot.format !== "opencode" || !Array.isArray(snapshot.messages)) {
    return undefined;
  }
  if (typeof snapshot.syncedAt !== "string" || snapshot.syncedAt.length === 0) return undefined;
  return {
    version: 1,
    format: "opencode",
    syncedAt: snapshot.syncedAt,
    messages: snapshot.messages,
    ...(snapshot.truncated === true ? { truncated: true } : {}),
  };
}

/** Direct COS body accessors used by the MySQL-indexed directory wrapper. */
export interface CosSessionBodyStore {
  indexKey(ownerUserId: string, workspaceId: string): string;
  sessionKey(ownerUserId: string, workspaceId: string, sessionId: string): string;
  readLegacyIndex(ownerUserId: string, workspaceId: string): Promise<AgentHistoryIndex | null>;
  readSessionBody(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
  ): Promise<{ record: AgentSessionRecord | null; etag: string | null }>;
  writeSessionMessagesDirect(
    ownerUserId: string,
    workspaceId: string,
    meta: AgentSessionMeta,
    messages: UIMessage[],
    options?: { etag?: string | null; replace?: boolean },
  ): Promise<{ record: AgentSessionRecord; etag: string | null }>;
  writeOpenCodeSnapshotDirect(
    ownerUserId: string,
    workspaceId: string,
    meta: AgentSessionMeta,
    snapshot: OpenCodeTranscriptSnapshot,
  ): Promise<{ mergedSnapshot: OpenCodeTranscriptSnapshot; messageCount: number }>;
  deleteSessionBody(ownerUserId: string, workspaceId: string, sessionId: string): Promise<void>;
}

export interface AgentHistoryStore {
  /** Directory-only lookup. Never trigger legacy index imports from host events. */
  getSessionNamesByIds?(ownerUserId: string, sessionIds: string[]): Promise<Map<string, string>>;
  indexKey(ownerUserId: string, workspaceId: string): string;
  sessionKey(ownerUserId: string, workspaceId: string, sessionId: string): string;
  listSessions(
    ownerUserId: string,
    workspaceId: string,
  ): Promise<{ sessions: AgentSessionMeta[]; activeSessionId: string; migratable: boolean }>;
  peekSessions(ownerUserId: string, workspaceId: string): Promise<AgentSessionMeta[]>;
  createSession(
    ownerUserId: string,
    workspaceId: string,
    name?: string,
  ): Promise<{ session: AgentSessionMeta; sessions: AgentSessionMeta[]; activeSessionId: string }>;
  renameSession(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
    name: string,
  ): Promise<{ sessions: AgentSessionMeta[]; activeSessionId: string }>;
  deleteSession(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
  ): Promise<{ sessions: AgentSessionMeta[]; activeSessionId: string }>;
  setActiveSession(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
  ): Promise<{ sessions: AgentSessionMeta[]; activeSessionId: string }>;
  getSession(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
  ): Promise<{
    session: AgentSessionMeta;
    messages: UIMessage[];
    etag: string | null;
    opencode?: OpenCodeTranscriptSnapshot;
  }>;
  sessionExists(ownerUserId: string, workspaceId: string, sessionId: string): Promise<boolean>;
  putSessionMessages(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
    messages: UIMessage[],
    options?: { etag?: string | null; replace?: boolean },
  ): Promise<{ session: AgentSessionMeta; messages: UIMessage[]; etag: string | null }>;
  putOpenCodeSnapshot(
    ownerUserId: string,
    workspaceId: string,
    sessionId: string,
    snapshot: OpenCodeTranscriptSnapshot,
  ): Promise<void>;
  migrateIfEmpty(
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
  ): Promise<{ migrated: boolean; sessions: AgentSessionMeta[]; activeSessionId: string }>;
}

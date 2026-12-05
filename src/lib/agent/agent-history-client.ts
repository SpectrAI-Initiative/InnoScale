import { readReplyUsage, withReplyUsage } from "@/lib/billing/reply-usage-types";
import type { UIMessage } from "ai";
import { stripFilePartsForStorage } from "@/lib/ai/message-attachments";
import {
  mergeMessageLists,
  messagesEqual,
  sanitizeStoredMessages,
} from "./sanitize-agent-messages";

export type AgentSession = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt?: string;
  messageCount?: number;
};

export type AgentSessionList = {
  sessions: AgentSession[];
  activeSessionId: string;
  migratable: boolean;
};

export type AgentSessionDetail = {
  session: AgentSession;
  messages: UIMessage[];
  etag: string | null;
};

const etagBySession = new Map<string, string | null>();
const persistChain = new Map<string, Promise<void>>();

function sessionCacheKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}:${sessionId}`;
}

async function readJson<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

export function rememberSessionEtag(
  workspaceId: string,
  sessionId: string,
  etag: string | null | undefined,
): void {
  etagBySession.set(sessionCacheKey(workspaceId, sessionId), etag ?? null);
}

export async function fetchAgentSessionList(workspaceId: string): Promise<AgentSessionList> {
  const response = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions`,
    { credentials: "include" },
  );
  if (!response.ok) {
    throw new Error(`Failed to list agent sessions (${response.status})`);
  }
  return readJson<AgentSessionList>(response);
}

export async function createAgentSession(
  workspaceId: string,
  name?: string,
): Promise<{ session: AgentSession; sessions: AgentSession[]; activeSessionId: string }> {
  const response = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(name ? { name } : {}),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to create agent session (${response.status})`);
  }
  return readJson(response);
}

export async function renameAgentSession(
  workspaceId: string,
  sessionId: string,
  name: string,
): Promise<{ sessions: AgentSession[]; activeSessionId: string }> {
  const response = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to rename agent session (${response.status})`);
  }
  return readJson(response);
}

export async function deleteAgentSession(
  workspaceId: string,
  sessionId: string,
): Promise<{ sessions: AgentSession[]; activeSessionId: string }> {
  const response = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE", credentials: "include" },
  );
  if (!response.ok) {
    throw new Error(`Failed to delete agent session (${response.status})`);
  }
  return readJson(response);
}

export async function setActiveAgentSession(
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions`,
    {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ activeSessionId: sessionId }),
    },
  );
}

export async function migrateAgentSessions(
  workspaceId: string,
  payload: { sessions: Array<AgentSession & { messages: UIMessage[] }>; activeSessionId?: string },
): Promise<AgentSessionList & { migrated: boolean }> {
  const response = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/migrate`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to migrate agent sessions (${response.status})`);
  }
  return readJson(response);
}

export async function fetchAgentSession(
  workspaceId: string,
  sessionId: string,
): Promise<AgentSessionDetail> {
  const response = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}`,
    { credentials: "include" },
  );
  if (!response.ok) {
    throw new Error(`Failed to load agent session (${response.status})`);
  }
  const detail = await readJson<AgentSessionDetail>(response);
  rememberSessionEtag(workspaceId, sessionId, detail.etag);
  return {
    ...detail,
    messages: sanitizeStoredMessages(detail.messages),
  };
}

export async function persistAgentMessages(
  workspaceId: string,
  sessionId: string,
  messages: UIMessage[],
  options?: { replace?: boolean },
): Promise<void> {
  const key = sessionCacheKey(workspaceId, sessionId);
  const previous = persistChain.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const payload = stripFilePartsForStorage(sanitizeStoredMessages(messages));
      const response = await fetch(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: payload,
            etag: etagBySession.get(key) ?? null,
            replace: options?.replace === true,
          }),
        },
      );
      if (!response.ok) return;
      const saved = await readJson<AgentSessionDetail>(response);
      rememberSessionEtag(workspaceId, sessionId, saved.etag);
    });
  persistChain.set(key, next);
  await next;
}

export function hydrateMessages(
  remote: UIMessage[],
  local: UIMessage[],
): { messages: UIMessage[]; shouldPersist: boolean } {
  const remoteById = new Map(remote.map(message => [message.id, message]));
  const merged = mergeMessageLists(remote, local).map(message => {
    const canonical = remoteById.get(message.id);
    return canonical ? withReplyUsage(message, readReplyUsage(canonical.metadata)) : message;
  });
  const shouldPersist = remote.length === 0 && local.length > 0
    || (!messagesEqual(merged, remote) && merged.length > remote.length);
  return { messages: merged, shouldPersist };
}

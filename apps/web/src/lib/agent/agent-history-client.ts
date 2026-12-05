import { ApiError, apiRequest } from "@/api/http";

/**
 * Agent session metadata. The list and per-session names live in COS (L1) and
 * stay the product's only authority for the rail, cold opens and other browsers.
 *
 * The frontend no longer reads or writes transcript bodies here: the control
 * plane exports OpenCode snapshots to COS, and the official App reads them
 * through the Gateway. Only the one-time upload of pre-COS local history
 * (`migrateAgentSessions`) still sends legacy message bodies.
 */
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

export type AgentSessionMutation = {
  sessions: AgentSession[];
  activeSessionId: string;
};

/** UIMessage bodies written by the pre-COS frontend; opaque to this app. */
type LegacyMessage = Record<string, unknown>;

function collectionPath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions`;
}

function sessionPath(workspaceId: string, sessionId: string): string {
  return `${collectionPath(workspaceId)}/${encodeURIComponent(sessionId)}`;
}

export async function fetchAgentSessionList(workspaceId: string): Promise<AgentSessionList> {
  return apiRequest<AgentSessionList>(collectionPath(workspaceId));
}

export async function createAgentSession(
  workspaceId: string,
  name?: string,
): Promise<{ session: AgentSession } & AgentSessionMutation> {
  return apiRequest(collectionPath(workspaceId), { method: "POST", body: name ? { name } : {} });
}

export async function renameAgentSession(
  workspaceId: string,
  sessionId: string,
  name: string,
): Promise<AgentSessionMutation> {
  return apiRequest(sessionPath(workspaceId, sessionId), { method: "PATCH", body: { name } });
}

export async function deleteAgentSession(
  workspaceId: string,
  sessionId: string,
): Promise<AgentSessionMutation> {
  return apiRequest(sessionPath(workspaceId, sessionId), { method: "DELETE" });
}

export async function setActiveAgentSession(workspaceId: string, sessionId: string): Promise<void> {
  await apiRequest(collectionPath(workspaceId), {
    method: "PATCH",
    body: { activeSessionId: sessionId },
  });
}

/** One-time move of local sessions into COS. The server re-sanitizes every body. */
export async function migrateAgentSessions(
  workspaceId: string,
  payload: { sessions: Array<AgentSession & { messages: LegacyMessage[] }>; activeSessionId?: string },
): Promise<AgentSessionList & { migrated: boolean }> {
  return apiRequest(`${collectionPath(workspaceId)}/migrate`, { method: "POST", body: payload });
}

export function isAgentSessionRequest(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

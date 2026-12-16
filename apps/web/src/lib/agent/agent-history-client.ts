import { ApiError, apiRequest } from "@/api/http";

/**
 * Agent session metadata. The list and per-session names live in COS (L1) and
 * stay the product's only authority for the rail, cold opens and other browsers.
 *
 * Live chat normally reads OpenCode messages through the Gateway. The detail
 * fetch below is only a cold-path fallback when Gateway returns an empty list
 * after restore (e.g. blank sandbox with a prior L1 export). Legacy UIMessage
 * bodies and the one-time `migrateAgentSessions` upload still use the same
 * session record.
 */
/** UIMessage / OpenCode message bodies; opaque to this client beyond display. */
type LegacyMessage = Record<string, unknown>;

export type AgentSession = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt?: string;
  messageCount?: number;
  model?: string;
  agentMode?: string;
  draft?: string;
};

/** L1 OpenCode export written by the control plane before idle/release. */
export type OpenCodeTranscriptSnapshot = {
  version: 1;
  format: "opencode";
  exportedAt: string;
  messages: LegacyMessage[];
  truncated?: boolean;
};

export type AgentSessionDetail = AgentSession & {
  messages: LegacyMessage[];
  opencode?: OpenCodeTranscriptSnapshot;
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

function collectionPath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions`;
}

function sessionPath(workspaceId: string, sessionId: string): string {
  return `${collectionPath(workspaceId)}/${encodeURIComponent(sessionId)}`;
}

export async function fetchAgentSessionList(workspaceId: string): Promise<AgentSessionList> {
  return apiRequest<AgentSessionList>(collectionPath(workspaceId));
}

/** Full session record including L1 transcript bodies (cold echo fallback). */
export async function fetchAgentSessionDetail(
  workspaceId: string,
  sessionId: string,
): Promise<AgentSessionDetail> {
  return apiRequest<AgentSessionDetail>(sessionPath(workspaceId, sessionId));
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

export async function updateAgentSessionPreferences(
  workspaceId: string,
  sessionId: string,
  patch: { model?: string; agentMode?: string; draft?: string },
): Promise<AgentSessionMutation> {
  return apiRequest(sessionPath(workspaceId, sessionId), { method: "PATCH", body: patch });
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

/**
 * In-memory data behind the mock API. Shaped like the real control-plane
 * responses so ported components behave as they do against the backend.
 */
import type { AgentSession, AgentSessionList } from "@/lib/agent/agent-history-client";
import type { AuthMeResponse, PublicUser } from "@/types/auth";
import type { Workspace } from "@/types";

const NOW = "2026-12-02T08:00:00.000Z";

export const MOCK_USER: PublicUser = {
  id: "user_demo",
  email: "demo@innoscale.cn",
  name: "演示用户",
  role: "user",
  isActive: true,
  lastLoginAt: NOW,
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: NOW,
};

export function mockAuthMe(): AuthMeResponse {
  return {
    user: MOCK_USER,
    session: { expiresAt: "2027-01-01T08:00:00.000Z" },
    authMode: "local",
    isAuthDisabled: false,
  };
}

export const MOCK_WORKSPACE_ROOTS = ["/data/workspaces"];

export const MOCK_WORKSPACE: Workspace = {
  id: "ws_demo",
  name: "钙钛矿稳定性",
  folderPath: "/data/workspaces/钙钛矿稳定性",
  description: null,
  isGitRepo: false,
  gitRemoteUrl: null,
  lastOpenedAt: NOW,
  createdAt: "2026-11-20T08:00:00.000Z",
  updatedAt: NOW,
};

function session(id: string, name: string, messageCount: number, createdAt: string): AgentSession {
  return { id, name, createdAt, updatedAt: NOW, messageCount };
}

/** Session list of the demo workspace. "Agent 3" is the newest. */
export function mockAgentSessionList(): AgentSessionList {
  return {
    sessions: [
      session("ses_demo_1", "Agent 1", 12, "2026-11-21T03:00:00.000Z"),
      session("ses_demo_2", "Agent 2", 4, "2026-11-25T09:30:00.000Z"),
      session("ses_demo_3", "Agent 3", 0, "2026-11-28T13:10:00.000Z"),
    ],
    activeSessionId: "ses_demo_3",
    migratable: false,
  };
}

/** Pin of the stand-in App build (built from apps/web/mock-app). */
export const MOCK_RUNTIME_PIN = "mock-v1";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type { AuthContext } from "@/lib/auth/server";

const mocks = vi.hoisted(() => ({
  requireWorkspaceAccess: vi.fn(),
  listSessions: vi.fn(),
  createSession: vi.fn(),
  setActiveSession: vi.fn(),
}));

vi.mock("@/lib/auth/ownership", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth/ownership")>(),
  requireWorkspaceAccess: mocks.requireWorkspaceAccess,
}));

vi.mock("@/lib/storage/agent-history", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage/agent-history")>(),
  getAgentHistoryStore: () => ({
    listSessions: mocks.listSessions,
    createSession: mocks.createSession,
    setActiveSession: mocks.setActiveSession,
  }),
}));

import { GET, PATCH, POST } from "./route";

const auth: AuthContext = {
  user: {
    id: "caller",
    email: "caller@example.com",
    name: "Caller",
    role: "user",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  session: { id: "s", expiresAt: "2027-01-01T00:00:00.000Z" },
  token: "t",
};

const workspace = {
  id: "4MdAJ5Ah3ioI-ld_d7yBo",
  ownerUserId: "u6U0lSh6ov7WOmRKpoVuH",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireWorkspaceAccess.mockResolvedValue({ auth, workspace });
});

describe("agent session collection", () => {
  it("lists sessions for the workspace owner, not the caller", async () => {
    mocks.listSessions.mockResolvedValue({
      sessions: [{ id: "s1", name: "Agent 1", createdAt: "", updatedAt: "", messageCount: 0 }],
      activeSessionId: "s1",
      migratable: true,
    });
    const response = await GET(
      new NextRequest("http://localhost/api/workspaces/ws/agent-sessions"),
      { params: Promise.resolve({ workspaceId: workspace.id }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.listSessions).toHaveBeenCalledWith(workspace.ownerUserId, workspace.id);
  });

  it("denies callers without workspace access", async () => {
    mocks.requireWorkspaceAccess.mockResolvedValue(
      NextResponse.json({ error: "Workspace access denied" }, { status: 403 }),
    );
    const response = await POST(
      new NextRequest("http://localhost/api/workspaces/ws/agent-sessions", {
        method: "POST",
        body: JSON.stringify({ name: "Agent 2" }),
      }),
      { params: Promise.resolve({ workspaceId: workspace.id }) },
    );
    expect(response.status).toBe(403);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("creates a session under the owner prefix", async () => {
    mocks.createSession.mockResolvedValue({
      session: { id: "s2", name: "Agent 2" },
      sessions: [],
      activeSessionId: "s2",
    });
    const response = await POST(
      new NextRequest("http://localhost/api/workspaces/ws/agent-sessions", {
        method: "POST",
        body: JSON.stringify({ name: "Agent 2" }),
      }),
      { params: Promise.resolve({ workspaceId: workspace.id }) },
    );
    expect(response.status).toBe(201);
    expect(mocks.createSession).toHaveBeenCalledWith(
      workspace.ownerUserId,
      workspace.id,
      "Agent 2",
    );
  });

  it("updates the active session", async () => {
    mocks.setActiveSession.mockResolvedValue({ sessions: [], activeSessionId: "s2" });
    const response = await PATCH(
      new NextRequest("http://localhost/api/workspaces/ws/agent-sessions", {
        method: "PATCH",
        body: JSON.stringify({ activeSessionId: "s2" }),
      }),
      { params: Promise.resolve({ workspaceId: workspace.id }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.setActiveSession).toHaveBeenCalledWith(
      workspace.ownerUserId,
      workspace.id,
      "s2",
    );
  });
});

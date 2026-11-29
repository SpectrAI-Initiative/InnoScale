import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type { AuthContext } from "@/lib/auth/server";

const mocks = vi.hoisted(() => ({
  requireWorkspaceAccess: vi.fn(),
  getSession: vi.fn(),
  putSessionMessages: vi.fn(),
  renameSession: vi.fn(),
  deleteSession: vi.fn(),
}));

vi.mock("@/lib/auth/ownership", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth/ownership")>(),
  requireWorkspaceAccess: mocks.requireWorkspaceAccess,
}));

vi.mock("@/lib/storage/agent-history", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage/agent-history")>(),
  getAgentHistoryStore: () => ({
    getSession: mocks.getSession,
    putSessionMessages: mocks.putSessionMessages,
    renameSession: mocks.renameSession,
    deleteSession: mocks.deleteSession,
  }),
}));

import { DELETE, GET, PATCH, PUT } from "./route";

const auth: AuthContext = {
  user: {
    id: "caller",
    email: "caller@example.com",
    name: "Caller",
    role: "admin",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  session: { id: "s", expiresAt: "2027-01-01T00:00:00.000Z" },
  token: "t",
};

const workspace = {
  id: "ws-1",
  ownerUserId: "owner-1",
};

const params = { params: Promise.resolve({ workspaceId: "ws-1", sessionId: "sess-1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireWorkspaceAccess.mockResolvedValue({ auth, workspace });
});

describe("agent session item", () => {
  it("loads messages for the workspace owner", async () => {
    mocks.getSession.mockResolvedValue({ session: { id: "sess-1" }, messages: [], etag: `"e"` });
    const response = await GET(
      new NextRequest("http://localhost/api/workspaces/ws-1/agent-sessions/sess-1"),
      params,
    );
    expect(response.status).toBe(200);
    expect(mocks.getSession).toHaveBeenCalledWith("owner-1", "ws-1", "sess-1");
  });

  it("saves messages with replace for clears", async () => {
    mocks.putSessionMessages.mockResolvedValue({ messages: [], etag: `"e2"` });
    const response = await PUT(
      new NextRequest("http://localhost/api/workspaces/ws-1/agent-sessions/sess-1", {
        method: "PUT",
        body: JSON.stringify({ messages: [], replace: true, etag: `"e"` }),
      }),
      params,
    );
    expect(response.status).toBe(200);
    expect(mocks.putSessionMessages).toHaveBeenCalledWith(
      "owner-1",
      "ws-1",
      "sess-1",
      [],
      { etag: `"e"`, replace: true },
    );
  });

  it("renames and deletes through the owner store", async () => {
    mocks.renameSession.mockResolvedValue({ sessions: [], activeSessionId: "sess-1" });
    mocks.deleteSession.mockResolvedValue({ sessions: [], activeSessionId: "other" });
    const renamed = await PATCH(
      new NextRequest("http://localhost/api/workspaces/ws-1/agent-sessions/sess-1", {
        method: "PATCH",
        body: JSON.stringify({ name: "钙钛矿" }),
      }),
      params,
    );
    expect(renamed.status).toBe(200);
    expect(mocks.renameSession).toHaveBeenCalledWith("owner-1", "ws-1", "sess-1", "钙钛矿");

    mocks.requireWorkspaceAccess.mockResolvedValue(
      NextResponse.json({ error: "Workspace access denied" }, { status: 403 }),
    );
    const denied = await DELETE(
      new NextRequest("http://localhost/api/workspaces/ws-1/agent-sessions/sess-1", { method: "DELETE" }),
      params,
    );
    expect(denied.status).toBe(403);
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });
});

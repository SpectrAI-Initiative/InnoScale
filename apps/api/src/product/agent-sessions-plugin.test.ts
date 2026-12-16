import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { SandboxCheckpointError } from "../broker/errors";
import type { SandboxBroker } from "../broker/broker";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps } from "../testing/memory-deps";

const history = vi.hoisted(() => ({
  listSessions: vi.fn(),
  deleteSession: vi.fn(),
  updateSession: vi.fn(),
}));

vi.mock("@/lib/auth/workspace-access", () => ({
  findOwnedWorkspace: vi.fn(async () => ({
    id: "ws-alice",
    ownerUserId: "alice",
    folderPath: "/research/alice",
    name: "alice",
  })),
}));

vi.mock("@/lib/storage/agent-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/agent-history")>();
  return {
    ...actual,
    getAgentHistoryStore: () => history,
  };
});

const originalAuthMode = process.env.AUTH_MODE;

function user(id: string): AuthContext {
  return {
    user: {
      id,
      email: `${id}@example.com`,
      name: id,
      role: "user",
      isActive: true,
      lastLoginAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    session: { id: `sess-${id}`, expiresAt: "2027-01-01T00:00:00.000Z" },
    token: `token-${id}`,
  };
}

function meta(id: string) {
  return {
    id,
    name: id,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    messageCount: 0,
  };
}

describe("DELETE agent session", () => {
  let app: FastifyInstance;
  const alice = user("alice");
  const release = vi.fn();

  beforeEach(async () => {
    process.env.AUTH_MODE = "local";
    release.mockReset();
    history.listSessions.mockReset();
    history.deleteSession.mockReset();
    history.updateSession.mockReset();
    history.listSessions.mockResolvedValue({
      sessions: [meta("ses_keep"), meta("ses_drop")],
      activeSessionId: "ses_drop",
    });
    history.deleteSession.mockResolvedValue({
      sessions: [meta("ses_keep")],
      activeSessionId: "ses_keep",
    });
    const memory = createMemoryDeps({
      users: [alice],
      workspaces: [],
      runtime: {
        baseUrl: "http://127.0.0.1:4096",
        password: "test",
        sandboxId: "static-sidecar",
        pin: "2.4.3",
        forceDeny: [],
      },
    });
    await memory.runtimeSessions.bind({
      productSessionId: "ses_drop",
      workspaceId: "ws-alice",
      ownerUserId: "alice",
      runtime: "opencode",
      directory: "/research/alice",
      sandboxId: "sbx-1",
      runtimePin: "2.4.3",
    });
    await memory.runtimeSessions.updateSessionIds(memory.runtimeSessions.rows.get("ses_drop")!.id, () => ["ses_oc"]);
    memory.deps.sandboxBroker = { release } as unknown as SandboxBroker;
    app = await buildApp({
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
      deps: memory.deps,
    });
  });

  afterEach(async () => {
    if (app) await app.close();
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  it("releases the sandbox and drops the binding before the COS row is removed", async () => {
    release.mockResolvedValueOnce({ sandboxId: "sbx-1", status: "terminated", checkpointId: null });
    const response = await app.inject({
      method: "DELETE",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop",
      headers: { cookie: cookieFor(alice) },
    });
    expect(response.statusCode).toBe(200);
    expect(release).toHaveBeenCalledWith({
      sessionId: "ses_drop",
      userId: "alice",
      reason: "session_closed",
    });
    expect(history.deleteSession).toHaveBeenCalledWith("alice", "ws-alice", "ses_drop");
    const again = await app.inject({
      method: "GET",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop/runtime",
      headers: { cookie: cookieFor(alice) },
    });
    // The binding is gone, and this test has no Agent History row, so the
    // session is not available rather than still "ready".
    expect(again.statusCode).toBe(403);
  });

  it("does not delete history when the sandbox checkpoint gate refuses", async () => {
    release.mockRejectedValueOnce(new SandboxCheckpointError("cos down"));
    const response = await app.inject({
      method: "DELETE",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop",
      headers: { cookie: cookieFor(alice) },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "sandbox_checkpoint_failed" });
    expect(history.deleteSession).not.toHaveBeenCalled();
    const still = await app.inject({
      method: "GET",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop/runtime",
      headers: { cookie: cookieFor(alice) },
    });
    expect(still.statusCode).toBe(200);
    expect(still.json()).toMatchObject({ state: "ready", opencodeSessionId: "ses_oc" });
  });

  it("refuses to delete the last session and does not touch the sandbox", async () => {
    history.listSessions.mockResolvedValue({
      sessions: [meta("ses_drop")],
      activeSessionId: "ses_drop",
    });
    const response = await app.inject({
      method: "DELETE",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop",
      headers: { cookie: cookieFor(alice) },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Keep at least one session" });
    expect(release).not.toHaveBeenCalled();
    expect(history.deleteSession).not.toHaveBeenCalled();
  });

  it("U52: PATCH updates model and agentMode preferences independently of name", async () => {
    history.updateSession.mockResolvedValueOnce({
      sessions: [{ ...meta("ses_drop"), model: "innoscale/deepseek-v4-pro", agentMode: "plan" }],
      activeSessionId: "ses_drop",
    });

    const response = await app.inject({
      method: "PATCH",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: JSON.stringify({ model: "innoscale/deepseek-v4-pro", agentMode: "plan" }),
    });

    expect(response.statusCode).toBe(200);
    expect(history.updateSession).toHaveBeenCalledWith("alice", "ws-alice", "ses_drop", {
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });
  });

  it("U51: PATCH forwards draft save and clear without falling back to rename", async () => {
    history.updateSession.mockResolvedValueOnce({
      sessions: [{ ...meta("ses_drop"), draft: "cross-device draft" }],
      activeSessionId: "ses_drop",
    });

    const saveRes = await app.inject({
      method: "PATCH",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: JSON.stringify({ draft: "cross-device draft" }),
    });
    expect(saveRes.statusCode).toBe(200);
    expect(history.updateSession).toHaveBeenCalledWith("alice", "ws-alice", "ses_drop", {
      draft: "cross-device draft",
    });

    history.updateSession.mockResolvedValueOnce({
      sessions: [meta("ses_drop")],
      activeSessionId: "ses_drop",
    });

    const clearRes = await app.inject({
      method: "PATCH",
      url: "/api/workspaces/ws-alice/agent-sessions/ses_drop",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: JSON.stringify({ draft: "" }),
    });
    expect(clearRes.statusCode).toBe(200);
    expect(history.updateSession).toHaveBeenLastCalledWith("alice", "ws-alice", "ses_drop", {
      draft: "",
    });
  });
});

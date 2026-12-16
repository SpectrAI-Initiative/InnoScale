import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import type { SandboxBroker } from "../broker/broker";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps, type MemoryWorkspace } from "../testing/memory-deps";

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  order: [] as string[],
  deleteWorkspaceHistory: vi.fn(async (ownerUserId: string, workspaceId: string) => {
    mocks.order.push(`cos:${ownerUserId}:${workspaceId}`);
    return { deletedSessionIds: [] as string[] };
  }),
}));

vi.mock("@/lib/storage/agent-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/agent-history")>();
  return {
    ...actual,
    getAgentHistoryStore: () => ({
      deleteWorkspaceHistory: mocks.deleteWorkspaceHistory,
    }),
  };
});

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => Promise.resolve(mocks.rows),
            limit: () => Promise.resolve(mocks.rows),
          }),
        }),
      }),
      delete: () => ({
        where: async () => {
          mocks.order.push("db:delete");
          mocks.rows = [];
        },
      }),
    },
  };
});

const originalAuthMode = process.env.AUTH_MODE;

afterEach(() => {
  if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
  else process.env.AUTH_MODE = originalAuthMode;
});

function user(id: string, role: "user" | "admin" = "user"): AuthContext {
  return {
    user: {
      id,
      email: `${id}@example.com`,
      name: id,
      role,
      isActive: true,
      lastLoginAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    session: { id: `sess-${id}`, expiresAt: "2027-01-01T00:00:00.000Z" },
    token: `token-${id}`,
  };
}

const alice = user("alice");

describe("product workspace routes", () => {
  beforeEach(() => {
    process.env.AUTH_MODE = "local";
    mocks.rows = [];
  });

  async function app() {
    const memory = createMemoryDeps({
      users: [alice],
      workspaces: [] as MemoryWorkspace[],
      runtime: {
        baseUrl: "http://opencode:4096",
        password: "runtime-password",
        sandboxId: "static-sidecar",
        pin: "2.4.3",
        forceDeny: [],
      },
    });
    return buildApp({
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
      deps: memory.deps,
    });
  }

  it("lists workspaces only for a signed-in caller", async () => {
    const listed = [{
      id: "ws-1",
      ownerUserId: "alice",
      name: "Lab",
      folderPath: "/research/users/alice/lab",
      description: null,
      isGitRepo: false,
      gitRemoteUrl: null,
      lastOpenedAt: "2026-12-01T00:00:00.000Z",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    }];
    mocks.rows = listed;

    const server = await app();
    try {
      const missing = await server.inject({ method: "GET", url: "/api/workspaces" });
      expect(missing.statusCode).toBe(401);
      expect(missing.json()).toEqual({ error: "Unauthorized" });

      const response = await server.inject({
        method: "GET",
        url: "/api/workspaces",
        headers: { cookie: cookieFor(alice) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(listed);
    } finally {
      await server.close();
    }
  });

  it("does not import next from the product routes", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const sources = readdirSync(dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    expect(sources.length).toBeGreaterThan(0);
    for (const name of sources) {
      const text = readFileSync(path.join(dir, name), "utf8");
      expect(text, name).not.toMatch(/from ["']next/);
    }
  });

  it("U42: cascade-releases sandboxes, bindings, and COS history before deleting the workspace row", async () => {
    mocks.order = [];
    mocks.deleteWorkspaceHistory.mockClear();
    const ws = {
      id: "ws-drop",
      ownerUserId: "alice",
      name: "Drop Lab",
      folderPath: "/research/users/alice/drop",
      description: null,
      isGitRepo: false,
      gitRemoteUrl: null,
      lastOpenedAt: "2026-12-01T00:00:00.000Z",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    mocks.rows = [ws];

    const memory = createMemoryDeps({
      users: [alice],
      workspaces: [],
      runtime: {
        baseUrl: "http://opencode:4096",
        password: "runtime-password",
        sandboxId: "static-sidecar",
        pin: "2.4.3",
        forceDeny: [],
      },
    });
    await memory.runtimeSessions.bind({
      productSessionId: "ses_in_ws",
      workspaceId: "ws-drop",
      ownerUserId: "alice",
      runtime: "opencode",
      directory: ws.folderPath,
      sandboxId: "sbx_ws",
      runtimePin: "2.4.3",
    });
    await memory.runtimeSessions.bind({
      productSessionId: "ses_other_ws",
      workspaceId: "ws-keep",
      ownerUserId: "alice",
      runtime: "opencode",
      directory: "/research/users/alice/keep",
      sandboxId: "sbx_keep",
      runtimePin: "2.4.3",
    });
    const releaseAllForWorkspace = vi.fn(async (workspaceId: string) => {
      mocks.order.push(`broker:${workspaceId}`);
      return 1;
    });
    const purgeSessionSnapshot = vi.fn(async (target: { sessionId: string }) => {
      mocks.order.push(`purge:${target.sessionId}`);
    });
    mocks.deleteWorkspaceHistory.mockImplementationOnce(async (ownerUserId: string, workspaceId: string) => {
      mocks.order.push(`cos:${ownerUserId}:${workspaceId}`);
      return { deletedSessionIds: ["ses_cold_1"] };
    });
    memory.deps.sandboxBroker = { releaseAllForWorkspace, purgeSessionSnapshot } as unknown as SandboxBroker;

    const server = await buildApp({
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
      deps: memory.deps,
    });
    try {
      const response = await server.inject({
        method: "DELETE",
        url: "/api/workspaces/ws-drop",
        headers: { cookie: cookieFor(alice) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true });
      expect(releaseAllForWorkspace).toHaveBeenCalledWith("ws-drop", "session_closed", "workspace deleted");
      expect(mocks.deleteWorkspaceHistory).toHaveBeenCalledWith("alice", "ws-drop");
      expect(purgeSessionSnapshot).toHaveBeenCalledWith({
        userId: "alice",
        workspaceId: "ws-drop",
        sessionId: "ses_cold_1",
      });
      expect(memory.runtimeSessions.rows.has("ses_in_ws")).toBe(false);
      expect(memory.runtimeSessions.rows.has("ses_other_ws")).toBe(true);
      expect(mocks.order).toEqual(["broker:ws-drop", "cos:alice:ws-drop", "purge:ses_cold_1", "db:delete"]);
    } finally {
      await server.close();
    }
  });
});

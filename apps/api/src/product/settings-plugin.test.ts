import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps } from "../testing/memory-deps";

const mocks = vi.hoisted(() => ({
  rows: [] as Array<{ key: string; value: string }>,
  updates: [] as Array<{ value: string }>,
  inserts: [] as Array<{ key: string; value: string }>,
  ensureRoots: vi.fn(() => ["/research/users/alice"]),
}));

function query() {
  const result = Promise.resolve(mocks.rows);
  return Object.assign(result, {
    where: () => query(),
    orderBy: () => query(),
    limit: () => query(),
  });
}

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    db: {
      select: () => ({ from: () => query() }),
      update: () => ({
        set: (values: { value: string }) => ({
          where: () => {
            mocks.updates.push(values);
            return Promise.resolve();
          },
        }),
      }),
      insert: () => ({
        values: (row: { key: string; value: string }) => {
          mocks.inserts.push(row);
          return Promise.resolve();
        },
      }),
    },
  };
});

vi.mock("@/lib/auth/workspace-roots", () => ({
  ensureEffectiveWorkspaceRoots: () => mocks.ensureRoots(),
  resolveProvisioningPath: () => {
    throw new Error("provisioning path is not used by the settings tests");
  },
}));

vi.mock("@/lib/cluster/config", async () => {
  const actual = await vi.importActual<typeof import("@/lib/cluster/config")>("@/lib/cluster/config");
  return {
    ...actual,
    getK8sConfig: async () => ({ apiUrl: "https://cluster.internal" }),
  };
});

const originalAuthMode = process.env.AUTH_MODE;

afterEach(() => {
  if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
  else process.env.AUTH_MODE = originalAuthMode;
});

function user(id: string, role: "user" | "admin"): AuthContext {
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

const alice = user("alice", "user");
const admin = user("admin", "admin");

describe("product settings routes", () => {
  beforeEach(() => {
    process.env.AUTH_MODE = "local";
    mocks.rows = [
      { key: "context_mode", value: "normal" },
      { key: "max_mode", value: "true" },
      { key: "style_theme", value: "cartoon" },
    ];
    mocks.updates = [];
    mocks.inserts = [];
    mocks.ensureRoots.mockReturnValue(["/research/users/alice"]);
  });

  async function server() {
    const memory = createMemoryDeps({
      users: [alice, admin],
      workspaces: [],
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

  it("returns workspace roots to a user and style theme to an admin", async () => {
    const running = await server();
    try {
      const missing = await running.inject({ method: "GET", url: "/api/settings" });
      expect(missing.statusCode).toBe(401);

      const userResponse = await running.inject({
        method: "GET",
        url: "/api/settings",
        headers: { cookie: cookieFor(alice) },
      });
      expect(userResponse.statusCode).toBe(200);
      expect(userResponse.json()).toMatchObject({
        workspaceRoots: ["/research/users/alice"],
        defaultBrowsePath: "/research/users/alice",
      });
      expect(userResponse.json()).not.toHaveProperty("styleTheme");
      expect(userResponse.json()).not.toHaveProperty("k8sConfig");

      mocks.ensureRoots.mockReturnValue(["/research"]);
      const adminResponse = await running.inject({
        method: "GET",
        url: "/api/settings",
        headers: { cookie: cookieFor(admin) },
      });
      expect(adminResponse.statusCode).toBe(200);
      expect(adminResponse.json()).toMatchObject({
        workspaceRoots: ["/research"],
        defaultBrowsePath: "/research",
        styleTheme: "cartoon",
        k8sConfig: { apiUrl: "https://cluster.internal" },
      });
    } finally {
      await running.close();
    }
  });

  it("lets an admin persist style_theme and refuses a user", async () => {
    const running = await server();
    try {
      const denied = await running.inject({
        method: "PATCH",
        url: "/api/settings",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: { style_theme: "retro-handheld" },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toEqual({ error: "Admin access required" });
      expect(mocks.updates).toEqual([]);
      expect(mocks.inserts).toEqual([]);

      const saved = await running.inject({
        method: "PATCH",
        url: "/api/settings",
        headers: { cookie: cookieFor(admin), "content-type": "application/json" },
        payload: { style_theme: "retro-handheld" },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ success: true });
      expect(mocks.updates).toEqual([{ value: "retro-handheld" }]);
    } finally {
      await running.close();
    }
  });
});

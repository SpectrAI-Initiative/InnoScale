import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps, type MemoryWorkspace } from "../testing/memory-deps";

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
}));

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
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { createMemoryDeps } from "../testing/memory-deps";

const originalAuthMode = process.env.AUTH_MODE;

afterEach(() => {
  if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
  else process.env.AUTH_MODE = originalAuthMode;
});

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

describe("SPA product routes", () => {
  beforeEach(() => {
    process.env.AUTH_MODE = "local";
  });

  async function app() {
    const memory = createMemoryDeps({
      users: [user("alice")],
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

  it("refuses an anonymous skills list", async () => {
    const server = await app();
    try {
      const response = await server.inject({ method: "GET", url: "/api/skills" });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "Unauthorized" });
    } finally {
      await server.close();
    }
  });

  it("refuses an anonymous deep-research session list", async () => {
    const server = await app();
    try {
      const response = await server.inject({
        method: "GET",
        url: "/api/deep-research/sessions?workspaceId=ws-alice",
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "Unauthorized" });
    } finally {
      await server.close();
    }
  });
});

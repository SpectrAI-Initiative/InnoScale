import { afterEach, describe, expect, it } from "vitest";
import {
  AUTH_SESSION_COOKIE,
  AUTH_SESSION_EXPIRES_COOKIE,
  AUTH_SESSION_SIGNATURE_COOKIE,
} from "@/lib/auth/constants";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps } from "../testing/memory-deps";

const originalAuthMode = process.env.AUTH_MODE;
const originalOidc = process.env.AUTH_OIDC_ENABLED;
const originalCookieSecure = process.env.AUTH_COOKIE_SECURE;

afterEach(() => {
  if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
  else process.env.AUTH_MODE = originalAuthMode;
  if (originalOidc === undefined) delete process.env.AUTH_OIDC_ENABLED;
  else process.env.AUTH_OIDC_ENABLED = originalOidc;
  if (originalCookieSecure === undefined) delete process.env.AUTH_COOKIE_SECURE;
  else process.env.AUTH_COOKIE_SECURE = originalCookieSecure;
});

const alice: AuthContext = {
  user: {
    id: "user-alice",
    email: "alice@example.com",
    name: "Alice",
    role: "user",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  session: { id: "sess-alice", expiresAt: "2099-01-01T00:00:00.000Z" },
  token: "token-alice",
};

function setCookies(headers: { "set-cookie"?: string | string[] | number }): string[] {
  const value = headers["set-cookie"];
  if (value === undefined) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

async function app() {
  process.env.AUTH_MODE = "local";
  delete process.env.AUTH_OIDC_ENABLED;
  process.env.AUTH_COOKIE_SECURE = "false";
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

describe("product auth routes", () => {
  it("answers 401 from GET /api/auth/me without a session", async () => {
    const server = await app();
    try {
      const response = await server.inject({ method: "GET", url: "/api/auth/me" });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "Unauthorized" });
    } finally {
      await server.close();
    }
  });

  it("returns the signed-in user from GET /api/auth/me", async () => {
    const server = await app();
    try {
      const response = await server.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { cookie: cookieFor(alice) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        user: alice.user,
        session: { expiresAt: alice.session.expiresAt },
        authMode: "local",
        isAuthDisabled: false,
      });
    } finally {
      await server.close();
    }
  });

  it("clears the session cookies on POST /api/auth/logout", async () => {
    const server = await app();
    try {
      const response = await server.inject({ method: "POST", url: "/api/auth/logout" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true });
      const cookies = setCookies(response.headers);
      expect(cookies.some((cookie) => cookie.startsWith(`${AUTH_SESSION_COOKIE}=`))).toBe(true);
      expect(cookies.some((cookie) => cookie.startsWith(`${AUTH_SESSION_EXPIRES_COOKIE}=`))).toBe(true);
      expect(cookies.some((cookie) => cookie.startsWith(`${AUTH_SESSION_SIGNATURE_COOKIE}=`))).toBe(true);
      for (const cookie of cookies) {
        expect(cookie).toContain("HttpOnly");
        expect(cookie).toContain("Expires=");
      }
    } finally {
      await server.close();
    }
  });

  it("sends an unconfigured OIDC start back to the login page", async () => {
    const server = await app();
    try {
      const response = await server.inject({ method: "GET", url: "/api/auth/oidc/start" });
      expect(response.statusCode).toBe(307);
      expect(response.headers.location).toBe("/login?oidc_unavailable=1");
      expect(response.headers["cache-control"]).toBe("no-store");
    } finally {
      await server.close();
    }
  });
});

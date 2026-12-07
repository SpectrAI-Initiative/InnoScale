import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps } from "../testing/memory-deps";
import type { SandboxBroker } from "./broker";
import { SandboxCheckpointError, SandboxNotFoundError } from "./errors";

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

describe("sandbox HTTP routes", () => {
  let app: FastifyInstance;
  const alice = user("alice");
  const release = vi.fn();
  const listForUser = vi.fn();

  beforeEach(async () => {
    process.env.AUTH_MODE = "local";
    release.mockReset();
    listForUser.mockReset();
    const memory = createMemoryDeps({
      users: [alice],
      workspaces: [],
      runtime: {
        baseUrl: "http://127.0.0.1:4096",
        password: "test",
        sandboxId: "static-sidecar",
        pin: "2.1.4",
        forceDeny: [],
      },
    });
    memory.deps.sandboxBroker = {
      listForUser,
      release,
    } as unknown as SandboxBroker;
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

  it("lists the caller's live sandboxes", async () => {
    listForUser.mockResolvedValueOnce([
      {
        id: "sb-1",
        sessionId: "ses_1",
        workspaceId: "ws-1",
        status: "ready",
        runtimePin: "2.1.4",
        lastCheckpointId: null,
        createdAt: "2026-12-06T00:00:00.000Z",
        readyAt: "2026-12-06T00:00:01.000Z",
      },
    ]);
    const response = await app.inject({
      method: "GET",
      url: "/api/sandbox/me",
      headers: { cookie: cookieFor(alice) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      sandboxes: [{ sandboxId: "sb-1", sessionId: "ses_1", status: "ready" }],
    });
    expect(listForUser).toHaveBeenCalledWith("alice");
  });

  it("releases the caller's sandbox by product session id", async () => {
    release.mockResolvedValueOnce({ sandboxId: "sb-1", status: "terminated", checkpointId: null });
    const response = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_1/release",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: JSON.stringify({}),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ sandboxId: "sb-1", status: "terminated" });
    expect(release).toHaveBeenCalledWith({
      sessionId: "ses_1",
      userId: "alice",
      reason: "user",
      force: false,
    });
  });

  it("forwards force:true on release", async () => {
    release.mockResolvedValueOnce({ sandboxId: "sb-1", status: "terminated", checkpointId: "cp-1" });
    const response = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_1/release",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: JSON.stringify({ force: true }),
    });
    expect(response.statusCode).toBe(200);
    expect(release).toHaveBeenCalledWith({
      sessionId: "ses_1",
      userId: "alice",
      reason: "user",
      force: true,
    });
  });

  it("maps missing sandboxes to 404 with a code", async () => {
    release.mockRejectedValueOnce(new SandboxNotFoundError());
    const response = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/missing/release",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: "{}",
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: "sandbox_not_found" });
  });

  it("maps checkpoint failures to 409", async () => {
    release.mockRejectedValueOnce(new SandboxCheckpointError("checkpoint failed"));
    const response = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_1/release",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: JSON.stringify({ force: false }),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "sandbox_checkpoint_failed" });
  });

  it("refuses unauthenticated release and list", async () => {
    const releaseResponse = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_1/release",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });
    expect(releaseResponse.statusCode).toBe(401);
    expect(releaseResponse.json()).toEqual({ error: "Unauthorized", code: "unauthorized" });

    const listResponse = await app.inject({ method: "GET", url: "/api/sandbox/me" });
    expect(listResponse.statusCode).toBe(401);
    expect(listResponse.json()).toMatchObject({ code: "unauthorized" });
    expect(release).not.toHaveBeenCalled();
    expect(listForUser).not.toHaveBeenCalled();
  });
});

describe("sandbox HTTP routes without a broker", () => {
  afterEach(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  it("does not register /api/sandbox when sandboxBroker is absent", async () => {
    process.env.AUTH_MODE = "local";
    const alice = user("alice");
    const memory = createMemoryDeps({
      users: [alice],
      workspaces: [],
      runtime: {
        baseUrl: "http://127.0.0.1:4096",
        password: "test",
        sandboxId: "static-sidecar",
        pin: "2.1.4",
        forceDeny: [],
      },
    });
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
        method: "POST",
        url: "/api/sandbox/sessions/ses_1/release",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: "{}",
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });
});

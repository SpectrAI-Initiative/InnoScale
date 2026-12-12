import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp, type AppOptions } from "../app";
import { loadConfig } from "../config";
import { createMemoryDeps, cookieFor, type MemoryWorkspace } from "../testing/memory-deps";
import { keepsOpenCodeSessionIds } from "./plugin";

const originalAuthMode = process.env.AUTH_MODE;

afterEach(() => {
  if (originalAuthMode === undefined) {
    delete process.env.AUTH_MODE;
  } else {
    process.env.AUTH_MODE = originalAuthMode;
  }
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
const bob = user("bob", "user");
const admin = user("admin", "admin");

const aliceWorkspace: MemoryWorkspace = {
  id: "ws-alice",
  folderPath: "/research/users/alice/workspace",
  ownerUserId: "alice",
};

const runtime = {
  baseUrl: "http://opencode:4096",
  password: "runtime-password",
  sandboxId: "static-sidecar",
  pin: "2.4.3",
  forceDeny: [] as string[],
};

const gateway = { path: "/api/opencode", sessionHeader: "x-innoscale-session" };

describe("keepsOpenCodeSessionIds", () => {
  it("keeps ids for restore, resume, and degraded-with-checkpoint", () => {
    expect(keepsOpenCodeSessionIds({ runtimeStatus: "restored", checkpointId: "cp_1" })).toBe(true);
    expect(keepsOpenCodeSessionIds({ runtimeStatus: "resumed" })).toBe(true);
    expect(keepsOpenCodeSessionIds({ runtimeStatus: "degraded", checkpointId: "cp_partial" })).toBe(true);
  });

  it("clears ids for fresh or degraded without a checkpoint", () => {
    expect(keepsOpenCodeSessionIds({ runtimeStatus: "fresh" })).toBe(false);
    expect(keepsOpenCodeSessionIds({ runtimeStatus: "degraded", checkpointId: null })).toBe(false);
    expect(keepsOpenCodeSessionIds({ runtimeStatus: "degraded" })).toBe(false);
    expect(keepsOpenCodeSessionIds(undefined)).toBe(false);
  });
});

describe("session binding", () => {
  let workspaces: MemoryWorkspace[];
  let options: AppOptions;
  let memory: ReturnType<typeof createMemoryDeps>;

  beforeEach(() => {
    process.env.AUTH_MODE = "local";
    workspaces = [aliceWorkspace, { id: "ws-bob", folderPath: "/research/users/bob/workspace", ownerUserId: "bob" }];
    memory = createMemoryDeps({
      users: [alice, bob, admin],
      workspaces,
      productSessions: ["alice/ws-alice/ses_chat1", "alice/ws-alice/ses_chat2"],
      runtime,
    });
    options = {
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
      deps: memory.deps,
    };
  });

  async function bind(body: object | undefined, as: AuthContext | null = alice) {
    const app = await buildApp(options);
    try {
      return await app.inject({
        method: "POST",
        url: "/api/agent-runtime/sessions",
        headers: as ? { cookie: cookieFor(as) } : {},
        payload: body,
      });
    } finally {
      await app.close();
    }
  }

  async function lookup(productSessionId: string, as = alice) {
    const app = await buildApp(options);
    try {
      return await app.inject({
        method: "GET",
        url: `/api/agent-runtime/sessions/${productSessionId}`,
        headers: { cookie: cookieFor(as) },
      });
    } finally {
      await app.close();
    }
  }

  const chat1 = { workspaceId: "ws-alice", productSessionId: "ses_chat1" };

  it("refuses a request without a proven session", async () => {
    const anonymous = await bind(chat1, null);
    expect(anonymous.statusCode).toBe(401);

    const app = await buildApp(options);
    try {
      const forged = await app.inject({
        method: "POST",
        url: "/api/agent-runtime/sessions",
        headers: { cookie: "INNOSCALE_session=token-alice; INNOSCALE_session_sig=forged" },
        payload: chat1,
      });
      expect(forged.statusCode).toBe(401);
    } finally {
      await app.close();
    }
    expect(memory.runtimeSessions.rows.size).toBe(0);
  });

  it("answers 400 for a missing or malformed id", async () => {
    for (const body of [undefined, {}, { workspaceId: "ws-alice" }, { ...chat1, productSessionId: "" }, { ...chat1, productSessionId: "x".repeat(192) }]) {
      expect((await bind(body)).statusCode).toBe(400);
    }
    expect(memory.runtimeSessions.rows.size).toBe(0);
  });

  it("binds a product session to its workspace folder and returns the gateway contract", async () => {
    const response = await bind(chat1);

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      productSessionId: "ses_chat1",
      workspaceId: "ws-alice",
      state: "pending",
      runtimePin: "2.4.3",
      sandboxId: "static-sidecar",
      opencodeSessionIds: [],
      gateway,
    });

    const row = memory.runtimeSessions.rows.get("ses_chat1");
    expect(row).toMatchObject({
      workspaceId: "ws-alice",
      ownerUserId: "alice",
      runtime: "opencode",
      directory: "/research/users/alice/workspace",
      sandboxId: "static-sidecar",
      runtimePin: "2.4.3",
      state: "pending",
      l2CheckpointKey: null,
    });
  });

  it("answers 200 with the same binding when called again", async () => {
    const first = await bind(chat1);
    const second = await bind(chat1);

    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(memory.runtimeSessions.rows.size).toBe(1);
  });

  it("refreshes the workspace-derived fields on rebind and keeps the runtime sessions", async () => {
    await bind(chat1);
    await memory.runtimeSessions.updateSessionIds(memory.runtimeSessions.rows.get("ses_chat1")!.id, (ids) => [
      ...ids,
      "ses_runtime1",
    ]);
    aliceWorkspace.folderPath = "/research/users/alice/moved";

    const response = await bind(chat1);

    expect(response.statusCode).toBe(200);
    expect(memory.runtimeSessions.rows.get("ses_chat1")).toMatchObject({
      directory: "/research/users/alice/moved",
      opencodeSessionIds: ["ses_runtime1"],
      state: "ready",
    });
  });

  it("hides another user's workspace and unknown product sessions behind a 404", async () => {
    const foreign = await bind(chat1, bob);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual({ error: "Workspace not found" });

    const missing = await bind({ ...chat1, productSessionId: "ses_missing" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Agent session not found" });

    expect(memory.runtimeSessions.rows.size).toBe(0);
  });

  it("answers 503, and records nothing, when Agent History cannot be read", async () => {
    // What the storage answers when it fails must not become the browser's answer.
    memory.deps.productSessionExists = async () => {
      throw Object.assign(new Error("<Error><Code>InvalidAccessKeyId</Code></Error>"), { statusCode: 403 });
    };

    const response = await bind(chat1);

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Agent history is unavailable" });
    expect(memory.runtimeSessions.rows.size).toBe(0);
  });

  it("refuses to move a binding to another workspace", async () => {
    memory.runtimeSessions.rows.set("ses_chat2", {
      id: "row-2",
      productSessionId: "ses_chat2",
      controlPlane: "test",
      workspaceId: "ws-bob",
      ownerUserId: "bob",
      runtime: "opencode",
      directory: "/research/users/bob/workspace",
      sandboxId: "static-sidecar",
      opencodeSessionIds: [],
      runtimePin: "2.4.3",
      l2CheckpointKey: null,
      state: "pending",
    });

    const response = await bind({ ...chat1, productSessionId: "ses_chat2" });

    expect(response.statusCode).toBe(409);
    expect(memory.runtimeSessions.rows.get("ses_chat2")?.workspaceId).toBe("ws-bob");
  });

  it("shows a binding to its owner and to admins only", async () => {
    await bind(chat1);

    expect((await lookup("ses_chat1")).statusCode).toBe(200);
    expect((await lookup("ses_chat1", admin)).statusCode).toBe(200);
    expect((await lookup("ses_chat1", bob)).statusCode).toBe(404);
    expect((await lookup("ses_unknown")).statusCode).toBe(404);
  });

  it("refuses a lookup without a proven session", async () => {
    await bind(chat1);
    const app = await buildApp(options);
    try {
      const response = await app.inject({ method: "GET", url: "/api/agent-runtime/sessions/ses_chat1" });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("records the workspace owner, not the admin who binds it", async () => {
    const response = await bind(chat1, admin);

    expect(response.statusCode).toBe(201);
    expect(memory.runtimeSessions.rows.get("ses_chat1")?.ownerUserId).toBe("alice");
    expect((await lookup("ses_chat1")).statusCode).toBe(200);
  });

  it("does not expose the binding routes without runtime dependencies", async () => {
    const app = await buildApp({
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
    });
    try {
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);

      const response = await app.inject({
        method: "POST",
        url: "/api/agent-runtime/sessions",
        headers: { cookie: cookieFor(alice) },
        payload: chat1,
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

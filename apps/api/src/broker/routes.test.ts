import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps } from "../testing/memory-deps";
import type { SandboxBroker } from "./broker";
import { SandboxCheckpointError, SandboxError, SandboxNotFoundError } from "./errors";
import { SandboxEventHub } from "./event-hub";
import type { SandboxQueueDispatcher } from "./queue-dispatcher";
import { MemorySandboxQueueStore } from "./queue-store";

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
  const pause = vi.fn();
  const hostOf = vi.fn();

  beforeEach(async () => {
    process.env.AUTH_MODE = "local";
    release.mockReset();
    listForUser.mockReset();
    pause.mockReset();
    hostOf.mockReset();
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
    memory.deps.sandboxBroker = {
      listForUser,
      release,
      pause,
      hostOf,
      quotaLimit: 2,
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
        runtimePin: "2.4.3",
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

  it("returns the host overview: states, active count and limit", async () => {
    listForUser.mockResolvedValueOnce([
      { id: "sb-1", sessionId: "ses_run", workspaceId: "ws-1", status: "busy", lastActiveAt: "2026-12-06T00:00:05.000Z", readyAt: "2026-12-06T00:00:01.000Z" },
      { id: "sb-2", sessionId: "ses_idle", workspaceId: "ws-1", status: "bound", lastActiveAt: "2026-12-06T00:00:03.000Z", readyAt: "2026-12-06T00:00:01.000Z" },
      { id: "sb-3", sessionId: "ses_zz", workspaceId: "ws-2", status: "paused", lastActiveAt: "2026-12-05T00:00:00.000Z", readyAt: null },
    ]);
    const response = await app.inject({
      method: "GET",
      url: "/api/sandbox/overview",
      headers: { cookie: cookieFor(alice) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      limit: 2,
      activeCount: 2,
      hosts: [
        { productSessionId: "ses_run", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-06T00:00:05.000Z", readyAt: "2026-12-06T00:00:01.000Z", holdsSlot: true },
        { productSessionId: "ses_idle", workspaceId: "ws-1", state: "idle", lastActiveAt: "2026-12-06T00:00:03.000Z", readyAt: "2026-12-06T00:00:01.000Z", holdsSlot: true },
        { productSessionId: "ses_zz", workspaceId: "ws-2", state: "sleeping", lastActiveAt: "2026-12-05T00:00:00.000Z", readyAt: null, holdsSlot: false },
      ],
    });
  });

  it("puts an idle host to sleep, and refuses to sleep a running one", async () => {
    hostOf.mockResolvedValueOnce({ id: "sb-2", userId: "alice", status: "bound" });
    pause.mockResolvedValueOnce({ sandboxId: "sb-2", status: "paused", checkpointId: "cp-2" });
    const slept = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_idle/pause",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: "{}",
    });
    expect(slept.statusCode).toBe(200);
    expect(slept.json()).toMatchObject({ status: "paused" });
    expect(pause).toHaveBeenCalledWith({ sessionId: "ses_idle", userId: "alice", reason: "user" });

    hostOf.mockResolvedValueOnce({ id: "sb-1", userId: "alice", status: "busy" });
    const running = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_run/pause",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: "{}",
    });
    expect(running.statusCode).toBe(409);
    expect(running.json()).toMatchObject({ code: "sandbox_busy" });
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("forwards force:true on pause when requested", async () => {
    hostOf.mockResolvedValueOnce({ id: "sb-2", userId: "alice", status: "bound" });
    pause.mockResolvedValueOnce({ sandboxId: "sb-2", status: "paused", checkpointId: null });
    const slept = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_idle/pause",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: JSON.stringify({ force: true }),
    });
    expect(slept.statusCode).toBe(200);
    expect(pause).toHaveBeenCalledWith({ sessionId: "ses_idle", userId: "alice", reason: "user", force: true });
  });

  it("releases instead when the provider cannot pause", async () => {
    hostOf.mockResolvedValueOnce({ id: "sb-2", userId: "alice", status: "bound" });
    pause.mockRejectedValueOnce(new SandboxError("no pause", "sandbox_pause_unsupported", 409));
    release.mockResolvedValueOnce({ sandboxId: "sb-2", status: "terminated", checkpointId: null });
    const response = await app.inject({
      method: "POST",
      url: "/api/sandbox/sessions/ses_idle/pause",
      headers: { cookie: cookieFor(alice), "content-type": "application/json" },
      payload: "{}",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "terminated" });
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

describe("sandbox queue HTTP routes & tenant isolation", () => {
  afterEach(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  it("enqueues, appends, cancels, enforces ownership/billing, and keeps overview strictly isolated per tenant", async () => {
    process.env.AUTH_MODE = "local";
    const alice = user("alice");
    const bob = user("bob");
    const memory = createMemoryDeps({
      users: [alice, bob],
      workspaces: [
        { id: "ws-a", folderPath: "/w/alice", ownerUserId: "alice" },
        { id: "ws-b", folderPath: "/w/bob", ownerUserId: "bob" },
      ],
      productSessions: ["alice/ws-a/a1", "alice/ws-a/a2", "bob/ws-b/bob-private-session"],
      runtime: {
        baseUrl: "http://127.0.0.1:4096",
        password: "test",
        sandboxId: "static-sidecar",
        pin: "2.4.3",
        forceDeny: [],
      },
    });
    const queueStore = new MemorySandboxQueueStore("test");
    const kick = vi.fn();
    memory.deps.sandboxBroker = {
      listForUser: vi.fn(async () => []),
      release: vi.fn(),
      pause: vi.fn(),
      hostOf: vi.fn(),
      quotaLimit: 2,
    } as unknown as SandboxBroker;
    memory.deps.sandboxQueueStore = queueStore;
    memory.deps.sandboxQueueDispatcher = { kick } as unknown as SandboxQueueDispatcher;

    const app = await buildApp({
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
      deps: memory.deps,
    });
    try {
      // Unauthorized/foreign session is refused with 403.
      const forbidden = await app.inject({
        method: "POST",
        url: "/api/sandbox/queue",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: JSON.stringify({ workspaceId: "ws-b", sessionId: "bob-private-session", prompt: "secret" }),
      });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toMatchObject({ code: "forbidden" });

      // Enqueue a1 (seq 1) for Alice, bob-private-session (seq 2) for Bob, and a2 (seq 3) for Alice.
      const r1 = await app.inject({
        method: "POST",
        url: "/api/sandbox/queue",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: JSON.stringify({ workspaceId: "ws-a", sessionId: "a1", prompt: "A1 prompt", reason: "user_quota" }),
      });
      expect(r1.statusCode).toBe(200);
      expect(r1.json()).toMatchObject({ created: true, item: { productSessionId: "a1", userPosition: 1, userTotal: 1, aheadCount: 0 } });

      const r2 = await app.inject({
        method: "POST",
        url: "/api/sandbox/queue",
        headers: { cookie: cookieFor(bob), "content-type": "application/json" },
        payload: JSON.stringify({ workspaceId: "ws-b", sessionId: "bob-private-session", prompt: "Bob secret prompt", reason: "platform_capacity" }),
      });
      expect(r2.statusCode).toBe(200);

      const r3 = await app.inject({
        method: "POST",
        url: "/api/sandbox/queue",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: JSON.stringify({ workspaceId: "ws-a", sessionId: "a2", prompt: "A2 prompt", reason: "platform_capacity" }),
      });
      expect(r3.statusCode).toBe(200);

      // Overview isolates Alice and Bob completely while exposing anonymized integer aheadCount.
      const ovAlice = await app.inject({
        method: "GET",
        url: "/api/sandbox/overview",
        headers: { cookie: cookieFor(alice) },
      });
      expect(ovAlice.statusCode).toBe(200);
      const ovBody = ovAlice.json() as { queue: Array<{ productSessionId: string; userPosition: number; userTotal: number; aheadCount: number; prompt: string }> };
      expect(ovBody.queue.map((q) => q.productSessionId)).toEqual(["a1", "a2"]);
      expect(ovBody.queue[0]).toMatchObject({ userPosition: 1, userTotal: 2, aheadCount: 0, prompt: "A1 prompt" });
      expect(ovBody.queue[1]).toMatchObject({ userPosition: 2, userTotal: 2, aheadCount: 2, prompt: "A2 prompt" });
      // A short hex substring such as "b1" can occur in Alice's random queue IDs.
      const bobQueueId = r2.json().item.queueId;
      expect(bobQueueId).toEqual(expect.any(String));
      const serialized = JSON.stringify(ovBody);
      for (const privateValue of ["bob-private-session", "ws-b", bobQueueId, "Bob secret prompt"]) {
        expect(serialized).not.toContain(privateValue);
      }

      // Patch appends follow-up prompt.
      const patched = await app.inject({
        method: "PATCH",
        url: "/api/sandbox/queue/a1",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: JSON.stringify({ prompt: "more detail" }),
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ item: { prompt: "A1 prompt\nmore detail" } });

      // Dispatching items cannot be edited, but can still be cancelled before submission.
      await queueStore.claim([...queueStore.rows.values()].find((r) => r.sessionId === "a2")!.id);
      const bound = { id: "sb-a2", sessionId: "a2", workspaceId: "ws-a", lastActiveAt: "2026-12-25T00:00:00Z" };
      for (const [status, state] of [["bound", "starting"], ["busy", "running"]] as const) {
        vi.mocked(memory.deps.sandboxBroker.listForUser).mockResolvedValueOnce([
          { ...bound, status } as Awaited<ReturnType<SandboxBroker["listForUser"]>>[number],
        ]);
        const overview = await app.inject({
          method: "GET", url: "/api/sandbox/overview", headers: { cookie: cookieFor(alice) },
        });
        expect(overview.json()).toMatchObject({
          activeCount: 1, hosts: [{ productSessionId: "a2", state, holdsSlot: true }],
        });
      }
      const patchDispatching = await app.inject({
        method: "PATCH",
        url: "/api/sandbox/queue/a2",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: JSON.stringify({ prompt: "late" }),
      });
      expect(patchDispatching.statusCode).toBe(409);

      const claimed = await queueStore.findActiveBySession("a2");
      const cancelA2 = (id: string) => app.inject({
        method: "DELETE", url: "/api/sandbox/queue/a2?queueId=" + id, headers: { cookie: cookieFor(alice) },
      });
      expect((await cancelA2("obsolete")).statusCode).toBe(404);
      expect(await queueStore.beginSubmission(claimed!.id, claimed!.attempts, new Date().toISOString())).toBe(true);
      expect((await cancelA2(claimed!.id)).statusCode).toBe(409);

      // Cancel returns prompt for draft restoration.
      const cancelled = await app.inject({
        method: "DELETE",
        url: "/api/sandbox/queue/a1",
        headers: { cookie: cookieFor(alice) },
      });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json()).toEqual({ cancelled: true, prompt: "A1 prompt\nmore detail" });
      expect(kick).toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("refuses enqueue with 402 when billing gate rejects", async () => {
    process.env.AUTH_MODE = "local";
    const alice = user("alice");
    const memory = createMemoryDeps({
      users: [alice],
      workspaces: [{ id: "ws-a", folderPath: "/w/alice", ownerUserId: "alice" }],
      productSessions: ["alice/ws-a/a1"],
      runtime: { baseUrl: "http://127.0.0.1:4096", password: "pw", sandboxId: "s", pin: "2.4.3", forceDeny: [] },
      eligibility: async () => ({ status: 402, body: { error: "余额不足", code: "billing_rejected" } }),
    });
    memory.deps.sandboxBroker = {
      listForUser: vi.fn(async () => []),
      release: vi.fn(),
      pause: vi.fn(),
      hostOf: vi.fn(),
      quotaLimit: 2,
    } as unknown as SandboxBroker;
    memory.deps.sandboxQueueStore = new MemorySandboxQueueStore("test");
    const app = await buildApp({
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
      deps: memory.deps,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/sandbox/queue",
        headers: { cookie: cookieFor(alice), "content-type": "application/json" },
        payload: JSON.stringify({ workspaceId: "ws-a", sessionId: "a1", prompt: "test" }),
      });
      expect(response.statusCode).toBe(402);
      expect(response.json()).toMatchObject({ code: "billing_rejected" });
    } finally {
      await app.close();
    }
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
        pin: "2.4.3",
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

describe("sandbox SSE stream & transitional host states", () => {
  afterEach(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  it("maps pausing and releasing statusDetail to non-slot-holding transitional states", async () => {
    process.env.AUTH_MODE = "local";
    const alice = user("alice");
    const memory = createMemoryDeps({
      users: [alice],
      workspaces: [],
      runtime: { baseUrl: "http://127.0.0.1:4096", password: "pw", sandboxId: "s", pin: "2.4.3", forceDeny: [] },
    });
    const eventHub = new SandboxEventHub();
    eventHub.publishUser("alice", "init");
    memory.deps.sandboxEventHub = eventHub;
    memory.deps.sandboxBroker = {
      listForUser: vi.fn(async () => [
        { id: "sb-1", sessionId: "ses_1", workspaceId: "ws-1", status: "busy", statusDetail: null, lastActiveAt: "2026-12-06T00:00:05.000Z", readyAt: "2026-12-06T00:00:01.000Z" },
        { id: "sb-2", sessionId: "ses_2", workspaceId: "ws-1", status: "bound", statusDetail: "pausing", lastActiveAt: "2026-12-06T00:00:04.000Z", readyAt: "2026-12-06T00:00:01.000Z" },
        { id: "sb-3", sessionId: "ses_3", workspaceId: "ws-1", status: "bound", statusDetail: "releasing", lastActiveAt: "2026-12-06T00:00:03.000Z", readyAt: "2026-12-06T00:00:01.000Z" },
      ]),
      release: vi.fn(),
      pause: vi.fn(),
      hostOf: vi.fn(),
      quotaLimit: 2,
    } as unknown as SandboxBroker;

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
        method: "GET",
        url: "/api/sandbox/overview",
        headers: { cookie: cookieFor(alice) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        limit: 2,
        activeCount: 1,
        version: 1,
        hosts: [
          { productSessionId: "ses_1", state: "running", holdsSlot: true },
          { productSessionId: "ses_2", state: "pausing", holdsSlot: false },
          { productSessionId: "ses_3", state: "releasing", holdsSlot: false },
        ],
      });
    } finally {
      await server.close();
    }
  });

  it("streams initial and pushed overview events over GET /api/sandbox/events and isolates users", async () => {
    process.env.AUTH_MODE = "local";
    const alice = user("alice");
    const bob = user("bob");
    const memory = createMemoryDeps({
      users: [alice, bob],
      workspaces: [],
      runtime: { baseUrl: "http://127.0.0.1:4096", password: "pw", sandboxId: "s", pin: "2.4.3", forceDeny: [] },
    });
    const eventHub = new SandboxEventHub();
    let aliceState: "bound" | "paused" = "bound";
    memory.deps.sandboxEventHub = eventHub;
    memory.deps.sandboxBroker = {
      listForUser: vi.fn(async (uid: string) =>
        uid === "alice"
          ? [{ id: "sb-1", sessionId: "ses_a", workspaceId: "ws-1", status: aliceState, statusDetail: null, lastActiveAt: "2026-12-06T00:00:05.000Z", readyAt: "2026-12-06T00:00:01.000Z" }]
          : [],
      ),
      release: vi.fn(),
      pause: vi.fn(),
      hostOf: vi.fn(),
      quotaLimit: 2,
    } as unknown as SandboxBroker;

    const server = await buildApp({
      config: loadConfig({
        OPENCODE_PASSWORD: "runtime-password",
        RELAY_KEY: "relay-key",
        DEEPSEEK_API_KEY: "sk-test",
      }),
      logger: false,
      deps: memory.deps,
    });
    await server.listen({ host: "127.0.0.1", port: 0 });
    const address = server.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const controller = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/sandbox/events`, {
        headers: { cookie: cookieFor(alice) },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const events: Array<{ version?: number; activeCount: number; hosts: Array<{ state: string }> }> = [];

      const readNextEvent = async () => {
        while (true) {
          const sep = buffer.indexOf("\n\n");
          if (sep >= 0) {
            const chunk = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
            if (dataLine) {
              const parsed = JSON.parse(dataLine.slice(6));
              events.push(parsed);
              return parsed;
            }
            continue;
          }
          const { value, done } = await reader.read();
          if (done) throw new Error("SSE stream closed prematurely");
          buffer += decoder.decode(value, { stream: true });
        }
      };

      const first = await readNextEvent();
      expect(first.activeCount).toBe(1);
      expect(first.hosts[0].state).toBe("idle");

      // Publishing to Bob does not emit to Alice; publishing to Alice pushes updated state.
      eventHub.publishUser("bob", "bob_only");
      aliceState = "paused";
      eventHub.publishUser("alice", "paused");

      const second = await readNextEvent();
      expect(second.activeCount).toBe(0);
      expect(second.hosts[0].state).toBe("sleeping");
      expect(second.version).toBeGreaterThan(first.version ?? 0);

      controller.abort();
      await reader.cancel().catch(() => undefined);
    } finally {
      controller.abort();
      await server.close();
    }
  });
});

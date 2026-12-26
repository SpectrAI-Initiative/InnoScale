import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp, type AppOptions } from "../app";
import { GATEWAY } from "../contract";
import { loadConfig } from "../config";
import { startFakeOpenCode, type FakeOpenCode } from "../testing/fake-opencode";
import { cookieFor, createMemoryDeps, type MemoryWorkspace } from "../testing/memory-deps";
import { createRuntimeRestoreStore, injectL1ContextToSession } from "../history/l1-context";
import { createSessionLauncher } from "./session-launcher";

/**
 * The answers of the runtime routes, as the frontend's own tests read them
 * (`apps/web/src/api/control-plane-contract.test.ts` reads the same file).
 */
const fixture = JSON.parse(
  readFileSync(new URL("../testing/fixtures/agent-runtime.json", import.meta.url), "utf8"),
) as {
  gateway: { sessionHeader: string };
  config: unknown;
  cold: Record<string, unknown>;
  ready: Record<string, unknown>;
  refusals: Record<
    "unauthorized" | "forbidden" | "historyUnavailable" | "runtimeUnavailable" | "sessionImportFailed" | "billing" | "quota",
    { status: number; body: Record<string, unknown> }
  >;
};

const PASSWORD = "runtime-password";
const PIN = "2.4.3";
const originalAuthMode = process.env.AUTH_MODE;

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

const aliceWorkspace: MemoryWorkspace = {
  id: "ws-alice",
  folderPath: "/research/users/alice/workspace",
  ownerUserId: "alice",
};

const RUNTIME = "/api/workspaces/ws-alice/agent-sessions/ses_example/runtime";

async function post(app: FastifyInstance, intent: unknown, as: AuthContext | null = alice, url = RUNTIME) {
  // `undefined` sends no body at all, which is one of the cases below.
  const payload = intent === undefined ? undefined : JSON.stringify(intent);
  return app.inject({
    method: "POST",
    url,
    // What the frontend's own request sends: a session cookie and JSON, or nothing.
    headers: {
      ...(as ? { cookie: cookieFor(as) } : {}),
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    payload,
  });
}

async function get(app: FastifyInstance, as: AuthContext | null = alice, url = RUNTIME) {
  return app.inject({ method: "GET", url, headers: as ? { cookie: cookieFor(as) } : {} });
}

describe("the runtime of a session, as the frontend asks for it", () => {
  let fake: FakeOpenCode;
  let memory: ReturnType<typeof createMemoryDeps>;
  let options: AppOptions;
  let app: FastifyInstance;

  beforeAll(async () => {
    fake = await startFakeOpenCode({ password: PASSWORD });
  });

  afterAll(async () => {
    await fake.close();
  });

  beforeEach(async () => {
    process.env.AUTH_MODE = "local";
    fake.reset({ sessions: [], nextIds: ["ses_runtime_example", "ses_second", "ses_third"] });
    fake.requests.length = 0;
    memory = createMemoryDeps({
      users: [alice, bob],
      workspaces: [aliceWorkspace],
      productSessions: ["alice/ws-alice/ses_example", "alice/ws-alice/ses_chat1"],
      runtime: { baseUrl: fake.url, password: PASSWORD, sandboxId: "static-sidecar", pin: PIN, forceDeny: ["webfetch"] },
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
    app = await buildApp(options);
  });

  afterEach(async () => {
    await app.close();
    if (originalAuthMode === undefined) {
      delete process.env.AUTH_MODE;
    } else {
      process.env.AUTH_MODE = originalAuthMode;
    }
  });

  /** The routes receive the dependencies when the app is built, so a replaced one needs a new app. */
  async function restart(): Promise<void> {
    await app.close();
    app = await buildApp(options);
  }

  const sessionsCreated = () => fake.requests.filter((request) => request.method === "POST" && request.path === "/api/session");

  describe("the addresses the frontend starts from", () => {
    it("answers the gateway, the app builds and the pin, exactly as in the shared fixture", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/api/agent-runtime/config",
        headers: { cookie: cookieFor(alice) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(fixture.config);
    });

    it("names the session header in the fixture exactly as the Gateway reads it", () => {
      expect(fixture.gateway.sessionHeader).toBe(GATEWAY.sessionHeader);
    });

    it("answers 401 without a proven session", async () => {
      const response = await app.inject({ method: "GET", url: "/api/agent-runtime/config" });

      expect(response.statusCode).toBe(fixture.refusals.unauthorized.status);
      expect(response.json()).toEqual(fixture.refusals.unauthorized.body);
    });
  });

  describe("looking", () => {
    it("answers cold for a session that is not running, and asks the runtime for nothing", async () => {
      const opened = await post(app, { intent: "open" });
      const read = await get(app);

      expect(opened.statusCode).toBe(200);
      expect(opened.json()).toEqual(fixture.cold);
      expect(read.json()).toEqual(fixture.cold);
      expect(fake.requests).toHaveLength(0);
      expect(memory.runtimeSessions.rows.size).toBe(0);
    });

    it("answers ready from the mapping once a runtime session exists, without asking Agent History", async () => {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "static-sidecar",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, (ids) => [...ids, "ses_runtime_example"]);
      memory.deps.productSessionExists = vi.fn();

      const response = await get(app);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(fixture.ready);
      expect(memory.deps.productSessionExists).not.toHaveBeenCalled();
      expect(fake.requests).toHaveLength(0);
    });

    it("refuses another user's session, an unknown session and an unknown workspace, all with the same answer", async () => {
      const foreign = await get(app, bob);
      const missing = await get(app, alice, "/api/workspaces/ws-alice/agent-sessions/ses_missing/runtime");
      const noWorkspace = await get(app, alice, "/api/workspaces/ws-nope/agent-sessions/ses_example/runtime");

      for (const response of [foreign, missing, noWorkspace]) {
        expect(response.statusCode).toBe(fixture.refusals.forbidden.status);
        expect(response.json()).toEqual(fixture.refusals.forbidden.body);
      }
    });

    it("answers 401 without a proven session", async () => {
      const read = await get(app, null);
      const opened = await post(app, { intent: "open" }, null);

      for (const response of [read, opened]) {
        expect(response.statusCode).toBe(fixture.refusals.unauthorized.status);
        expect(response.json()).toEqual(fixture.refusals.unauthorized.body);
      }
    });

    it("answers 503, which is no decision about the session, when Agent History cannot be read", async () => {
      memory.deps.productSessionExists = async () => {
        throw Object.assign(new Error("<Error><Code>InvalidAccessKeyId</Code></Error>"), { statusCode: 403 });
      };
      await restart();

      const response = await get(app);

      expect(response.statusCode).toBe(fixture.refusals.historyUnavailable.status);
      expect(response.json()).toEqual(fixture.refusals.historyUnavailable.body);
    });

    it("refuses an intent it does not know", async () => {
      for (const body of [undefined, {}, { intent: "start" }, { intent: "OPEN" }]) {
        const response = await post(app, body);
        expect(response.statusCode).toBe(400);
      }
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe("continuing", () => {
    it("binds the session and asks the runtime for its first session, in the binding's directory", async () => {
      const response = await post(app, { intent: "continue" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(fixture.ready);
      expect(memory.runtimeSessions.rows.get("ses_example")).toMatchObject({
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        directory: aliceWorkspace.folderPath,
        runtimePin: PIN,
        opencodeSessionIds: ["ses_runtime_example"],
        state: "ready",
      });

      const [created] = sessionsCreated();
      expect(created).toMatchObject({ method: "POST", path: "/api/session" });
      expect(Object.fromEntries(created.query)).toEqual({ "location[directory]": aliceWorkspace.folderPath });
      expect(JSON.parse(created.body.toString("utf8"))).toEqual({
        location: { directory: aliceWorkspace.folderPath },
        permissions: [{ action: "webfetch", resource: "*", effect: "deny" }],
      });
      // The runtime's own credentials and directory; nothing that identifies the browser.
      expect(created.headers.authorization).toBe(`Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`);
      expect(created.headers.cookie).toBeUndefined();
      expect(created.headers["x-opencode-directory"]).toBe(encodeURIComponent(aliceWorkspace.folderPath));
      // AGS rejects a body without Content-Type before OpenCode sees it.
      expect(created.headers["content-type"]).toBe("application/json");
    });

    it("continues a session that already runs without asking the runtime again", async () => {
      await post(app, { intent: "continue" });
      fake.requests.length = 0;

      const again = await post(app, { intent: "continue" });

      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(fixture.ready);
      expect(fake.requests).toHaveLength(0);
    });

    it("creates one runtime session however many continues arrive together", async () => {
      const responses = await Promise.all(
        Array.from({ length: 3 }, () => post(app, { intent: "continue" })),
      );

      for (const response of responses) {
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(fixture.ready);
      }
      expect(sessionsCreated()).toHaveLength(1);
    });

    it("sends Billing's refusal, and the sandbox limit, before anything is started", async () => {
      for (const refusal of [fixture.refusals.billing, fixture.refusals.quota]) {
        memory.deps.checkEligibility = async () => ({ status: refusal.status as 402 | 429, body: refusal.body });
        await restart();

        const response = await post(app, { intent: "continue" });

        expect(response.statusCode).toBe(refusal.status);
        expect(response.json()).toEqual(refusal.body);
      }
      expect(sessionsCreated()).toHaveLength(0);
      expect(memory.runtimeSessions.rows.size).toBe(0);
    });

    it("refuses to continue a session of another user, and starts nothing", async () => {
      const response = await post(app, { intent: "continue" }, bob);

      expect(response.statusCode).toBe(fixture.refusals.forbidden.status);
      expect(response.json()).toEqual(fixture.refusals.forbidden.body);
      expect(fake.requests).toHaveLength(0);
      expect(memory.runtimeSessions.rows.size).toBe(0);
    });

    it("answers 503 when the runtime cannot be reached, and leaves the session cold", async () => {
      const offline = createMemoryDeps({
        users: [alice],
        workspaces: [aliceWorkspace],
        productSessions: ["alice/ws-alice/ses_example"],
        runtime: { baseUrl: "http://127.0.0.1:1", password: PASSWORD, sandboxId: "static-sidecar", pin: PIN, forceDeny: [] },
      });
      const offlineApp = await buildApp({
        config: loadConfig({
          OPENCODE_PASSWORD: "runtime-password",
          RELAY_KEY: "relay-key",
          DEEPSEEK_API_KEY: "sk-test",
        }),
        logger: false,
        deps: offline.deps,
      });
      try {
        const response = await post(offlineApp, { intent: "continue" });

        expect(response.statusCode).toBe(fixture.refusals.runtimeUnavailable.status);
        expect(response.json()).toEqual(fixture.refusals.runtimeUnavailable.body);
        const read = await get(offlineApp);
        expect(read.json()).toEqual(fixture.cold);
      } finally {
        await offlineApp.close();
      }
    });

    it("answers 503 when the runtime does not answer with a session", async () => {
      fake.reset({ sessions: [], nextIds: [] });

      const response = await post(app, { intent: "continue" });

      expect(response.statusCode).toBe(fixture.refusals.runtimeUnavailable.status);
      expect(response.json()).toEqual(fixture.refusals.runtimeUnavailable.body);
      const read = await get(app);
      expect(read.json()).toEqual(fixture.cold);
    });

    it("says a sleeping host is cold with host.state=sleeping, without waking it", async () => {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "sbx_paused",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, () => ["ses_with_history"]);
      memory.deps.isSandboxUsable = vi.fn(async () => false);
      memory.deps.describeHost = vi.fn(async () => ({ state: "sleeping" as const, lastActiveAt: "2026-12-06T00:00:00.000Z" }));
      memory.deps.acquireSandbox = vi.fn();
      await restart();

      const opened = await post(app, { intent: "open" });
      expect(opened.statusCode).toBe(200);
      expect(opened.json()).toEqual({
        ...fixture.cold,
        host: { state: "sleeping", lastActiveAt: "2026-12-06T00:00:00.000Z" },
      });
      expect(memory.deps.acquireSandbox).not.toHaveBeenCalled();

      memory.deps.describeHost = vi.fn(async () => null);
      await restart();
      expect((await get(app)).json()).toMatchObject({ state: "cold", host: { state: "none", lastActiveAt: null } });
    });

    it("keeps the OpenCode session when continue lands on a sandbox restored from the checkpoint", async () => {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "sbx_released",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, () => ["ses_with_history"]);
      memory.deps.isSandboxUsable = vi.fn(async () => true);
      memory.deps.acquireSandbox = vi.fn(async () => ({
        sandboxId: "sbx_restored",
        runtimePin: PIN,
        runtimeStatus: "restored" as const,
        checkpointId: "cp_1",
      }));
      await restart();

      const continued = await post(app, { intent: "continue" });

      expect(continued.statusCode).toBe(200);
      expect(continued.json()).toMatchObject({ state: "ready", opencodeSessionId: "ses_with_history" });
      expect(memory.runtimeSessions.rows.get("ses_example")).toMatchObject({
        sandboxId: "sbx_restored",
        opencodeSessionIds: ["ses_with_history"],
      });
      expect(sessionsCreated()).toHaveLength(0);
    });

    it("keeps the OpenCode session when continue lands on a degraded restore that still applied the checkpoint", async () => {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "sbx_released",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, () => ["ses_with_history"]);
      memory.deps.isSandboxUsable = vi.fn(async () => true);
      memory.deps.acquireSandbox = vi.fn(async () => ({
        sandboxId: "sbx_degraded",
        runtimePin: PIN,
        runtimeStatus: "degraded" as const,
        checkpointId: "cp_partial",
      }));
      await restart();

      const continued = await post(app, { intent: "continue" });

      expect(continued.statusCode).toBe(200);
      expect(continued.json()).toMatchObject({ state: "ready", opencodeSessionId: "ses_with_history" });
      expect(memory.runtimeSessions.rows.get("ses_example")).toMatchObject({
        sandboxId: "sbx_degraded",
        opencodeSessionIds: ["ses_with_history"],
      });
      expect(sessionsCreated()).toHaveLength(0);
    });

    it("returns cold on open when sandbox is dead, and clears stale OpenCode ids when continue swaps to a fresh sandbox", async () => {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "sbx_dead",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, () => ["ses_stale_oc"]);
      let alive = false;
      memory.deps.isSandboxUsable = vi.fn(async ({ verifyAlive }) => {
        if (verifyAlive) return alive;
        return alive;
      });
      memory.deps.acquireSandbox = vi.fn(async () => {
        alive = true;
        return {
          sandboxId: "sbx_fresh",
          runtimePin: PIN,
          runtimeStatus: "fresh" as const,
        };
      });
      await restart();

      const opened = await post(app, { intent: "open" });
      expect(opened.statusCode).toBe(200);
      expect(opened.json()).toEqual(fixture.cold);
      expect(memory.deps.isSandboxUsable).toHaveBeenCalledWith({
        productSessionId: "ses_example",
        verifyAlive: true,
      });

      const continued = await post(app, { intent: "continue" });
      expect(continued.statusCode).toBe(200);
      expect(continued.json()).toMatchObject({
        state: "ready",
        opencodeSessionId: "ses_runtime_example",
      });
      expect(memory.runtimeSessions.rows.get("ses_example")).toMatchObject({
        sandboxId: "sbx_fresh",
        opencodeSessionIds: ["ses_runtime_example"],
      });
      expect(sessionsCreated()).toHaveLength(1);
    });

    it("imports the COS transcript into the same OpenCode session when the sandbox is new", async () => {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "sbx_dead",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, () => ["ses_stale_oc"]);
      memory.deps.loadOpenCodeTranscript = async () => ({
        sessionId: "ses_stale_oc",
        messages: [{ id: "msg_1", opencodeSessionId: "ses_stale_oc", parts: [{ type: "text", text: "hello" }] }],
      });
      memory.deps.acquireSandbox = vi.fn(async () => ({
        sandboxId: "sbx_fresh",
        runtimePin: PIN,
        runtimeStatus: "fresh" as const,
      }));
      await restart();

      const continued = await post(app, { intent: "continue" });
      expect(continued.statusCode).toBe(200);
      expect(continued.json()).toMatchObject({ state: "ready", opencodeSessionId: "ses_stale_oc" });
      expect(memory.runtimeSessions.rows.get("ses_example")).toMatchObject({
        sandboxId: "sbx_fresh",
        opencodeSessionIds: ["ses_stale_oc"],
      });
      expect(sessionsCreated()).toHaveLength(1);
      const imported = fake.requests.find((request) => request.method === "POST" && request.path === "/api/experimental/session/import");
      expect(JSON.parse(imported!.body.toString("utf8"))).toMatchObject({
        info: { id: "ses_stale_oc", projectID: "proj_test" },
        messages: [{ id: "msg_1", parts: [{ type: "text", text: "hello" }] }],
      });
    });

    /** Binds the session to a sandbox that is gone and gives it the transcript of its earlier OpenCode session. */
    async function staleSession() {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "sbx_dead",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, () => ["ses_stale_oc"]);
      memory.deps.loadOpenCodeTranscript = async () => ({
        sessionId: "ses_stale_oc",
        messages: [{ id: "msg_1", opencodeSessionId: "ses_stale_oc", parts: [{ type: "text", text: "hello" }] }],
      });
      memory.deps.acquireSandbox = vi.fn(async () => ({
        sandboxId: "sbx_fresh",
        runtimePin: PIN,
        runtimeStatus: "fresh" as const,
      }));
      await restart();
    }

    const importsRequested = () =>
      fake.requests.filter((request) => request.method === "POST" && request.path === "/api/experimental/session/import");
    const sessionsDeleted = () =>
      fake.requests.filter((request) => request.method === "DELETE" && request.path.startsWith("/api/session/"));

    it("removes the blank session that only lent its project id", async () => {
      await staleSession();

      await post(app, { intent: "continue" });

      // One blank session was created for its project id (the first id the runtime hands out) ...
      expect(sessionsCreated()).toHaveLength(1);
      // ... and deleted once the import was checked, so it does not stay in the user's list.
      expect(sessionsDeleted().map((request) => request.path)).toEqual(["/api/session/ses_runtime_example"]);
      expect(fake.sessions.map((session) => session.id)).toEqual(["ses_stale_oc"]);
    });

    it("reads the session back after the import and sends the transcript again when it did not take", async () => {
      await staleSession();
      fake.refuseImports = 1;

      const continued = await post(app, { intent: "continue" });

      expect(continued.statusCode).toBe(200);
      expect(continued.json()).toMatchObject({ state: "ready", opencodeSessionId: "ses_stale_oc" });
      expect(importsRequested()).toHaveLength(2);
      expect(sessionsDeleted()).toHaveLength(1);
      // The count is read with the route the chat reads history with.
      const read = fake.requests.find((request) => request.method === "GET" && request.path === "/api/session/ses_stale_oc/message");
      expect(read?.query.get("location[directory]")).toBe(aliceWorkspace.folderPath);
    });

    it("keeps the import when the runtime took the session but its messages could not be counted", async () => {
      await staleSession();
      // Both reads of the message list fail; the import itself is accepted.
      fake.refuseMessageLists = 2;

      const continued = await post(app, { intent: "continue" });

      expect(continued.statusCode).toBe(200);
      expect(continued.json()).toMatchObject({ state: "ready", opencodeSessionId: "ses_stale_oc" });
      // A read that failed is no reason to send the transcript again.
      expect(importsRequested()).toHaveLength(1);
      expect(memory.runtimeSessions.rows.get("ses_example")!.opencodeSessionIds).toEqual(["ses_stale_oc"]);
    });

    it("imports once when two continue requests arrive together", async () => {
      await staleSession();

      const [first, second] = await Promise.all([post(app, { intent: "continue" }), post(app, { intent: "continue" })]);

      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect(importsRequested()).toHaveLength(1);
      expect(sessionsCreated()).toHaveLength(1);
      expect(fake.sessions.filter((session) => session.id === "ses_stale_oc")).toHaveLength(1);
    });

    it("answers 503 and opens no empty conversation when the transcript cannot be restored, and tries again on the next continue", async () => {
      await staleSession();
      fake.refuseImports = 2;

      const refused = await post(app, { intent: "continue" });

      expect(refused.statusCode).toBe(fixture.refusals.sessionImportFailed.status);
      expect(refused.json()).toEqual(fixture.refusals.sessionImportFailed.body);
      expect(importsRequested()).toHaveLength(2);
      // The binding names no session, so no empty one was started for the user.
      expect(memory.runtimeSessions.rows.get("ses_example")!.opencodeSessionIds).toEqual([]);
      expect(fake.sessions.map((session) => session.id)).toEqual([]);
      expect((await get(app)).json()).toEqual(fixture.cold);

      // The sandbox is still there; the next continue restores the conversation into it.
      memory.deps.acquireSandbox = vi.fn(async () => ({
        sandboxId: "sbx_fresh",
        runtimePin: PIN,
        runtimeStatus: "resumed" as const,
      }));
      await restart();
      const continued = await post(app, { intent: "continue" });

      expect(continued.statusCode).toBe(200);
      expect(continued.json()).toMatchObject({ state: "ready", opencodeSessionId: "ses_stale_oc" });
      expect(memory.runtimeSessions.rows.get("ses_example")).toMatchObject({
        sandboxId: "sbx_fresh",
        opencodeSessionIds: ["ses_stale_oc"],
      });
      expect(sessionsCreated()).toHaveLength(2);
      expect(sessionsDeleted()).toHaveLength(2);
    });

    it("tells the frontend when the sandbox lost the state of its last checkpoint", async () => {
      const bound = await memory.runtimeSessions.bind({
        productSessionId: "ses_example",
        workspaceId: "ws-alice",
        ownerUserId: "alice",
        runtime: "opencode",
        directory: aliceWorkspace.folderPath,
        sandboxId: "sbx_degraded",
        runtimePin: PIN,
      });
      await memory.runtimeSessions.updateSessionIds(bound.id, () => ["ses_with_history"]);
      memory.deps.isSandboxUsable = vi.fn(async () => true);
      memory.deps.sandboxRestoreNotice = vi.fn(async () => "2 workspace files from the checkpoint are missing");
      await restart();

      const read = await get(app);

      expect(read.statusCode).toBe(200);
      const expected: Record<string, unknown> = {
        ...(fixture.ready as Record<string, unknown>),
        opencodeSessionId: "ses_with_history",
        restoreNotice: "2 workspace files from the checkpoint are missing",
      };
      expect(read.json()).toEqual(expected);
      expect(memory.deps.sandboxRestoreNotice).toHaveBeenCalledExactlyOnceWith("ses_example");
  });

  it("bridges COS L1 history on rebuilt sessions, sets contextBridged, and omits bridge fields on empty history", async () => {
      const restoreNotes = createRuntimeRestoreStore();
      let withHistory = true;
      const runtimeTarget = { baseUrl: fake.url, password: PASSWORD, sandboxId: "static-sidecar", pin: PIN, forceDeny: ["webfetch"] };
      memory.deps.restoreNotes = restoreNotes;
      memory.deps.sessionLauncher = createSessionLauncher({
        runtime: runtimeTarget,
        runtimeSessions: memory.runtimeSessions,
        restoreNotes,
        loadHistoryRecord: async () =>
          withHistory
            ? {
                session: {
                  id: "ses_example",
                  name: "Rebuilt session",
                  createdAt: "2026-12-24T00:00:00.000Z",
                  updatedAt: "2026-12-24T00:05:00.000Z",
                  messageCount: 2,
                },
                messages: [],
                opencode: {
                  version: 1,
                  format: "opencode",
                  syncedAt: "2026-12-24T00:05:00.000Z",
                  messages: [
                    { role: "user", parts: [{ type: "text", text: "Remember AURORA-7391." }] },
                    { role: "assistant", parts: [{ type: "text", text: "Got it, AURORA-7391." }] },
                  ],
                },
              }
            : {
                session: {
                  id: "ses_chat1",
                  name: "Fresh session",
                  createdAt: "2026-12-24T00:00:00.000Z",
                  updatedAt: "2026-12-24T00:00:00.000Z",
                  messageCount: 0,
                },
                messages: [],
              },
        injectContext: injectL1ContextToSession,
      });
      await restart();

      // Rebuilt session with prior L1 history receives l1_history injection and reports contextBridged.
      const rebuiltPost = await post(app, { intent: "continue" });
      expect(rebuiltPost.statusCode).toBe(200);
      expect(rebuiltPost.json()).toMatchObject({
        state: "ready",
        opencodeSessionId: "ses_runtime_example",
        runtimeStatus: "rebuilt",
        contextBridged: true,
        restoreNotes: ["l1_history_bridged"],
      });
      expect(fake.instructions.get("ses_runtime_example")?.l1_history).toContain("Remember AURORA-7391.");

      const rebuiltGet = await get(app);
      expect(rebuiltGet.statusCode).toBe(200);
      expect(rebuiltGet.json()).toMatchObject({
        contextBridged: true,
        runtimeStatus: "rebuilt",
      });

      // Brand-new empty session must NOT receive injection and omits bridge fields.
      withHistory = false;
      const freshUrl = "/api/workspaces/ws-alice/agent-sessions/ses_chat1/runtime";
      const freshPost = await post(app, { intent: "continue" }, alice, freshUrl);
      expect(freshPost.statusCode).toBe(200);
      const freshJson = freshPost.json() as Record<string, unknown>;
      expect(freshJson.opencodeSessionId).toBe("ses_second");
      expect(freshJson).not.toHaveProperty("contextBridged");
      expect(freshJson).not.toHaveProperty("runtimeStatus");
      expect(freshJson).not.toHaveProperty("restoreNotes");
      expect(fake.instructions.get("ses_second")).toBeUndefined();
    });
  });
});

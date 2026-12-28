import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import * as ledger from "@/lib/billing/ledger";
import { buildApp, type AppOptions } from "../app";
import type { AppDeps } from "../deps";
import { SandboxPausedError, SandboxProviderError, SandboxQuotaExceededError, SandboxStoppedError } from "../broker/errors";
import { loadConfig } from "../config";
import { startFakeOpenCode, type FakeOpenCode, type FakeRequest } from "../testing/fake-opencode";
import { cookieFor, createMemoryDeps, type MemoryWorkspace } from "../testing/memory-deps";

const DIRECTORY = "/research/users/alice/workspace";
const PRODUCT = "ses_chat1";
const PASSWORD = "runtime-password";
const GATEWAY = "/api/opencode";

const originalAuthMode = process.env.AUTH_MODE;

afterAll(() => {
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

const workspaces: MemoryWorkspace[] = [{ id: "ws-alice", folderPath: DIRECTORY, ownerUserId: "alice" }];

let fake: FakeOpenCode;

const RUNTIME_STATE = {
  sessions: [
    { id: "ses_live", directory: DIRECTORY },
    { id: "ses_child", directory: DIRECTORY, parentID: "ses_live" },
    { id: "ses_foreign", directory: "/research/users/bob/workspace" },
  ],
  nextIds: ["ses_new1", "ses_new2", "ses_forked"],
};

beforeAll(async () => {
  process.env.AUTH_MODE = "local";
  fake = await startFakeOpenCode({ password: PASSWORD, ...RUNTIME_STATE });
});

afterAll(async () => {
  await fake.close();
});

describe("gateway", () => {
  let options: AppOptions;
  let memory: ReturnType<typeof createMemoryDeps>;

  beforeEach(async () => {
    fake.requests.length = 0;
    fake.reset(RUNTIME_STATE);
    memory = createMemoryDeps({
      users: [alice, bob, admin],
      workspaces,
      runtime: { baseUrl: fake.url, password: PASSWORD, sandboxId: "static-sidecar", pin: "2.4.3", forceDeny: ["shell"] },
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
    await memory.runtimeSessions.bind({
      productSessionId: PRODUCT,
      workspaceId: "ws-alice",
      ownerUserId: "alice",
      runtime: "opencode",
      directory: DIRECTORY,
      sandboxId: "static-sidecar",
      runtimePin: "2.4.3",
    });
    await memory.runtimeSessions.updateSessionIds(memory.runtimeSessions.rows.get(PRODUCT)!.id, () => ["ses_live"]);
  });

  const binding = () => memory.runtimeSessions.rows.get(PRODUCT)!;
  const last = () => fake.requests[fake.requests.length - 1];
  const bodyOf = (request: FakeRequest) => JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;

  /** Sends a request through the Gateway as `as` (alice by default; null sends no cookies). */
  async function via(
    method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT",
    path: string,
    init: {
      as?: AuthContext | null;
      productSessionId?: string | null;
      headers?: Record<string, string>;
      body?: Buffer | string;
    } = {},
  ) {
    const as = init.as === undefined ? alice : init.as;
    const app = await buildApp(options);
    try {
      return await app.inject({
        method,
        url: `${GATEWAY}${path}`,
        headers: {
          ...(as ? { cookie: cookieFor(as) } : {}),
          ...(init.productSessionId === null ? {} : { "x-innoscale-session": init.productSessionId ?? PRODUCT }),
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          ...init.headers,
        },
        payload: init.body,
      });
    } finally {
      await app.close();
    }
  }

  /** Runs the app on a real port, for the streaming and disconnect cases `inject` cannot express. */
  async function listening(run: (baseUrl: string) => Promise<void>) {
    const app = await buildApp(options);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      await app.close();
    }
  }

  function open(baseUrl: string, path: string) {
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = http.request(
        `${baseUrl}${GATEWAY}${path}`,
        { headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT } },
        resolve,
      );
      request.on("error", reject);
      request.end();
    });
  }

  async function until(condition: () => boolean, label: string) {
    for (let i = 0; i < 200; i += 1) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  describe("who and what a request must prove", () => {
    it("answers 400 without the session header", async () => {
      const response = await via("GET", "/api/info", { productSessionId: null });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "Missing x-innoscale-session header" });
      expect(fake.requests).toHaveLength(0);
    });

    it("answers 401 without a proven session", async () => {
      const anonymous = await via("GET", "/api/info", { as: null });
      const forged = await via("GET", "/api/info", {
        headers: { cookie: "INNOSCALE_session=token-alice; INNOSCALE_session_sig=forged" },
      });

      expect(anonymous.statusCode).toBe(401);
      expect(forged.statusCode).toBe(401);
      expect(fake.requests).toHaveLength(0);
    });

    it("answers 404 for a binding that is not the caller's, and lets an admin through", async () => {
      expect((await via("GET", "/api/info", { productSessionId: "ses_unknown" })).statusCode).toBe(404);
      expect((await via("GET", "/api/info", { as: bob })).statusCode).toBe(404);
      expect((await via("GET", "/api/info", { as: admin })).statusCode).toBe(200);
      expect(fake.requests).toHaveLength(1);
    });

    it("answers 404 outside the OpenCode routes and 403 for a refused one, without calling the runtime", async () => {
      expect((await via("GET", "")).statusCode).toBe(404);
      expect((await via("GET", "/agent-runtime/sessions")).statusCode).toBe(404);
      expect((await via("GET", "/api%2F..%2Fagent-runtime/sessions")).statusCode).toBe(404);
      expect((await via("GET", "/api/config")).statusCode).toBe(403);
      expect((await via("GET", "/%61pi/config")).statusCode).toBe(403);
      expect((await via("GET", "/api//config")).statusCode).toBe(403);
      expect((await via("GET", "/API/CONFIG")).statusCode).toBe(403);
      expect((await via("PUT", "/api/experimental/mcp/github", { body: "{}" })).statusCode).toBe(403);
      expect((await via("POST", "/api/shell", { body: '{"command":"id"}' })).statusCode).toBe(403);
      expect(fake.requests).toHaveLength(0);
    });

    it("returns the sandbox error when the runtime cannot be reached, instead of an internal 500", async () => {
      memory.deps.runtimeFor = async () => {
        throw new SandboxProviderError("Sandbox sbx_paused has no endpoint");
      };
      const down = await via("GET", "/api/session/ses_live");
      expect(down.statusCode).toBe(502);
      expect(down.json()).toMatchObject({ code: "sandbox_provider_error" });
      expect(fake.requests).toHaveLength(0);

      memory.deps.runtimeFor = async () => {
        throw new SandboxQuotaExceededError(2, ["other"]);
      };
      const capped = await via("GET", "/api/session/ses_live");
      expect(capped.statusCode).toBe(429);
      expect(capped.json()).toMatchObject({ code: "sandbox_quota_exceeded" });
    });

    it("answers 409 sandbox_paused / 410 sandbox_stopped and never wakes a host itself", async () => {
      memory.deps.runtimeFor = async () => {
        throw new SandboxPausedError();
      };
      const asleep = await via("GET", "/api/session/ses_live/message");
      expect(asleep.statusCode).toBe(409);
      expect(asleep.json()).toMatchObject({ code: "sandbox_paused" });

      memory.deps.runtimeFor = async () => {
        throw new SandboxStoppedError();
      };
      const gone = await via("GET", "/api/session/ses_live/message");
      expect(gone.statusCode).toBe(410);
      expect(gone.json()).toMatchObject({ code: "sandbox_stopped" });
      expect(fake.requests).toHaveLength(0);
    });

    it("checks web MCP before dispatching a prompt on an already bound session", async () => {
      memory.deps.runtimeFor = async () => ({ ...memory.deps.runtime, expectWebSearch: true });
      await via("POST", "/api/session/ses_live/prompt", { body: JSON.stringify({ text: "hi" }) });
      expect(fake.requests.map(r => r.path).filter(p => p === "/api/mcp" || p.endsWith("/prompt")))
        .toEqual(["/api/mcp", "/api/session/ses_live/prompt"]);
    });

    it("marks the host running for a prompt turn and idle again once the turn settles", async () => {
      const events: string[] = [];
      memory.deps.onTurnStart = async ({ productSessionId }) => {
        events.push(`start:${productSessionId}`);
      };
      memory.deps.onTurnEnd = async ({ productSessionId }) => {
        events.push(`end:${productSessionId}`);
      };
      options = { ...options, gatewaySettlePollMs: 5 };
      const app = await buildApp(options);
      try {
        const response = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "hi" }),
        });
        expect(response.statusCode).toBe(200);
        expect(events[0]).toBe(`start:${PRODUCT}`);
        await until(() => events.includes(`end:${PRODUCT}`), "turn end");
        expect(events).toEqual([`start:${PRODUCT}`, `end:${PRODUCT}`]);
      } finally {
        await app.close();
      }
    });

    it("ends the turn at once when the runtime refuses the prompt", async () => {
      const events: string[] = [];
      memory.deps.onTurnStart = async () => {
        events.push("start");
      };
      memory.deps.onTurnEnd = async () => {
        events.push("end");
      };
      await memory.runtimeSessions.updateSessionIds(binding().id, () => ["ses_live", "ses_gone"]);
      const response = await via("POST", "/api/session/ses_gone/prompt", { body: "{}" });
      expect(response.statusCode).toBe(404);
      expect(events).toEqual(["start", "end"]);
    });

    it("keeps the runtime session of the path to the binding", async () => {
      const own = await via("GET", "/api/session/ses_live");
      const foreign = await via("GET", "/api/session/ses_foreign/message");
      const unknown = await via("GET", "/api/session/ses_nobody/message");
      const forgedPrompt = await via("POST", "/api/session/ses_foreign/prompt", { body: "{}" });

      expect(own.statusCode).toBe(200);
      expect(own.json().data.id).toBe("ses_live");
      for (const response of [foreign, unknown, forgedPrompt]) {
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "Runtime session is not part of this agent session" });
      }
      // Only the lookups of the unrecorded sessions reached the runtime, one per request.
      expect(fake.requests.map((request) => request.path)).toEqual([
        "/api/session/ses_live",
        "/api/session/ses_foreign",
        "/api/session/ses_nobody",
        "/api/session/ses_foreign",
      ]);
      expect(binding().opencodeSessionIds).toEqual(["ses_live"]);
    });

    it("admits a session the runtime created under a bound one, in the binding's directory", async () => {
      const response = await via("GET", "/api/session/ses_child");

      expect(response.statusCode).toBe(200);
      expect(binding().opencodeSessionIds).toEqual(["ses_live", "ses_child"]);

      fake.requests.length = 0;
      expect((await via("GET", "/api/session/ses_child")).statusCode).toBe(200);
      // Recorded now, so the second request went straight through.
      expect(fake.requests).toHaveLength(1);
    });
  });

  describe("what reaches the runtime", () => {
    it("carries the method, path, query and body, with the runtime's credentials and directory instead of the browser's", async () => {
      const body = '{"parts":[{"type":"text","text":"hello"}]}';
      const response = await via("POST", "/api/echo?auth_token=steal&limit=5", {
        headers: {
          authorization: "Bearer browser-token",
          "x-opencode-directory": encodeURIComponent("/other"),
          "x-requested-with": "fetch",
        },
        body,
      });

      expect(response.statusCode).toBe(200);
      const seen = response.json();
      expect(seen.method).toBe("POST");
      expect(seen.path).toBe("/api/echo");
      expect(seen.body).toBe(body);
      expect(seen.query).toEqual({ limit: "5", "location[directory]": DIRECTORY });

      expect(seen.headers.authorization).toBe(`Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`);
      expect(seen.headers["x-opencode-directory"]).toBe(encodeURIComponent(DIRECTORY));
      expect(seen.headers["x-requested-with"]).toBe("fetch");
      expect(seen.headers.cookie).toBeUndefined();
      expect(seen.headers["x-innoscale-session"]).toBeUndefined();
      expect(seen.headers.host).toBe(new URL(fake.url).host);
    });

    it("pins the directory even when the browser names another one in the query", async () => {
      const response = await via("GET", "/api/echo?location%5Bdirectory%5D=%2Fother");

      expect(response.json().query["location[directory]"]).toBe(DIRECTORY);
    });

    it("forwards an allowed path exactly as the browser spelled it", async () => {
      await via("GET", "/api/fs/read/%2Fresearch%2Fdir%2Ffile%20name.txt?q=a%20b");

      expect(last().path).toBe("/api/fs/read/%2Fresearch%2Fdir%2Ffile%20name.txt");
      expect(last().query.get("q")).toBe("a b");
    });

    it("passes the status and headers of the runtime through, and the response body untouched", async () => {
      const response = await via("GET", "/api/info");

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("application/json");
      expect(response.body).toBe('{"data":{"id":"fake-opencode","version":"2.4.3"}}');
      expect(response.body).not.toContain(PASSWORD);
    });

    it("passes a byte range and a cached answer through with their headers", async () => {
      const range = await via("GET", "/api/file", { headers: { range: "bytes=0-9" } });
      const cached = await via("GET", "/api/file", { headers: { "if-none-match": '"file-etag"' } });

      expect(range.statusCode).toBe(206);
      expect(range.rawPayload).toEqual(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
      expect(range.headers["content-range"]).toBe("bytes 0-9/1024");
      expect(range.headers.etag).toBe('"file-etag"');
      expect(cached.statusCode).toBe(304);
    });

    it.each([404, 502])("rechecks a bound history read returning HTTP %i during host replacement", async (status) => {
      let paused = false;
      memory.deps.runtimeFor = async () => {
        if (paused) throw new SandboxPausedError();
        return memory.deps.runtime;
      };
      const headers = { "x-innoscale-history-fallback": "l1" };
      const path = "/api/session/ses_live/message";
      let yieldDuringRead = false;
      fake.intercept = (req, res) => {
        if (req.path !== path) return false;
        paused = yieldDuringRead;
        res.writeHead(status, { "content-type": "text/plain" });
        res.end("upstream failure");
        return true;
      };

      const live = await via("GET", path, { headers });
      expect(live.statusCode).toBe(status);
      expect(live.body).toBe("upstream failure");
      yieldDuringRead = true;
      const archived = await via("GET", path, { headers });
      expect(archived.statusCode).toBe(204);
      expect(archived.headers["x-innoscale-history-fallback"]).toBe("l1");
      expect(archived.headers["cache-control"]).toBe("no-store");
      paused = false;
      expect((await via("GET", path)).statusCode).toBe(status);
      expect((await via("GET", path, { headers, as: bob })).statusCode).toBe(404);
    });

    it("does not probe a replacement sandbox for an in-flight old transcript", async () => {
      const runtimeFor = vi.fn(async () => memory.deps.runtime);
      memory.deps.runtimeFor = runtimeFor;
      const path = "/api/session/ses_live/message";
      fake.intercept = (req, res) => {
        if (req.path !== path) return false;
        memory.runtimeSessions.rows.set(PRODUCT, {
          ...binding(), sandboxId: "replacement", opencodeSessionIds: ["ses_new"],
        });
        res.writeHead(404);
        res.end();
        return true;
      };
      const result = await via("GET", path, { headers: { "x-innoscale-history-fallback": "l1" } });
      expect(result.statusCode).toBe(204);
      expect(result.headers["x-innoscale-history-fallback"]).toBe("l1");
      expect(runtimeFor).toHaveBeenCalledTimes(1);
      expect(fake.requests).toHaveLength(1);
    });

    it("signals a cold read only to an opted-in reader after the broker confirms host loss", async () => {
      let stopped = false;
      memory.deps.runtimeFor = async () => {
        if (stopped) throw new SandboxStoppedError();
        return { ...memory.deps.runtime, baseUrl: "http://127.0.0.1:1" };
      };
      memory.deps.onRuntimeUnreachable = async () => { stopped = true; };
      const path = "/api/session/ses_live/message";
      const headers = { "x-innoscale-history-fallback": "l1" };
      const lost = await via("GET", path, { headers });
      expect(lost.statusCode).toBe(204);
      expect(lost.headers["x-innoscale-history-fallback"]).toBe("l1");
      expect((await via("GET", path)).statusCode).toBe(410);
      expect((await via("GET", "/api/session/ses_other/message", { headers })).statusCode).toBe(410);
      expect((await via("GET", path, { headers, as: bob })).statusCode).toBe(404);
    });

    it("answers 502 when the runtime cannot be reached", async () => {
      memory.deps.runtime.baseUrl = "http://127.0.0.1:1";

      const response = await via("GET", "/api/info");

      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ error: "Agent runtime is unavailable" });
    });

    it("answers 502, not a refusal, when the runtime cannot be asked about an unrecorded session", async () => {
      memory.deps.runtime.baseUrl = "http://127.0.0.1:1";
      const unreachable = vi.fn(async () => undefined);
      memory.deps.onRuntimeUnreachable = unreachable;

      const response = await via("GET", "/api/session/ses_never_recorded");

      // "Not yours" (404) would tell the browser a session it may own does not exist.
      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ error: "Agent runtime is unavailable" });
      expect(unreachable).toHaveBeenCalledWith(expect.objectContaining({ productSessionId: PRODUCT }));
    });

    it("notifies onRuntimeUnreachable when a forwarded runtime request fails at network level", async () => {
      memory.deps.runtime.baseUrl = "http://127.0.0.1:1";
      const unreachable = vi.fn(async () => undefined);
      memory.deps.onRuntimeUnreachable = unreachable;

      const response = await via("GET", "/api/info");

      expect(response.statusCode).toBe(502);
      expect(unreachable).toHaveBeenCalledWith(expect.objectContaining({ productSessionId: PRODUCT }));
    });

    it("marks the sandbox busy once the runtime accepts a prompt, and settled once the turn is over", async () => {
      const started = vi.fn(async () => undefined);
      const ended = vi.fn(async () => undefined);
      memory.deps.onTurnStart = started;
      memory.deps.onTurnEnd = ended;

      // A prompt the runtime refuses starts nothing.
      const refused = await via("POST", "/api/session/ses_gone/prompt", { body: JSON.stringify({ text: "hi" }) });
      expect(refused.statusCode).toBe(404);
      expect(started).not.toHaveBeenCalled();

      fake.reset({ sessions: [{ id: "ses_live", directory: DIRECTORY, settled: true }], nextIds: [] });
      const accepted = await via("POST", "/api/session/ses_live/prompt", { body: JSON.stringify({ text: "hi" }) });

      expect(accepted.statusCode).toBe(200);
      // Busy from the moment the turn exists, before its answer streams: pausing the sandbox meanwhile would kill it.
      expect(started).toHaveBeenCalledExactlyOnceWith({ productSessionId: PRODUCT });
      await vi.waitFor(() => expect(ended).toHaveBeenCalledExactlyOnceWith({ productSessionId: PRODUCT }), { timeout: 15_000 });
    }, 20_000);

    it("puts a prompt's inline attachments on the sandbox before forwarding it", async () => {
      const staged: Array<{ productSessionId: string; directory: string; names: string[] }> = [];
      const stage: NonNullable<AppDeps["stagePromptFiles"]> = async ({ productSessionId, directory, files }) => {
        staged.push({ productSessionId, directory, names: files.map((file) => file.relativePath) });
        return files.map((file) => file.relativePath);
      };
      memory.deps.stagePromptFiles = vi.fn(stage);
      fake.reset({ sessions: [{ id: "ses_live", directory: DIRECTORY, settled: true }], nextIds: [] });

      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const accepted = await via("POST", "/api/session/ses_live/prompt", {
        body: JSON.stringify({
          text: "which panels are true?",
          files: [{ uri: `data:image/png;base64,${png.toString("base64")}`, mime: "image/png", name: "images/01.png" }],
        }),
      });

      expect(accepted.statusCode).toBe(200);
      expect(staged).toEqual([{ productSessionId: PRODUCT, directory: DIRECTORY, names: ["input/images/01.png"] }]);
      // A prompt is preceded by the Gateway's own usage snapshot, so find it by path.
      const forwarded = bodyOf(fake.requests.find((request) => request.path.endsWith("/prompt"))!);
      // The model is told where the bytes are, and still gets the image itself.
      expect(forwarded.text).toBe(
        "which panels are true?\n\n[attachments] Saved in the working directory: ./input/images/01.png",
      );
      expect(forwarded.files).toHaveLength(1);
    }, 20_000);

    it("forwards the prompt unchanged when the sandbox refuses the attachment", async () => {
      memory.deps.stagePromptFiles = vi.fn(async () => {
        throw new Error("sandbox is gone");
      });
      fake.reset({ sessions: [{ id: "ses_live", directory: DIRECTORY, settled: true }], nextIds: [] });

      const body = JSON.stringify({
        text: "look",
        files: [{ uri: `data:image/png;base64,${Buffer.from("png").toString("base64")}`, name: "a.png" }],
      });
      const accepted = await via("POST", "/api/session/ses_live/prompt", { body });

      // Staging is not worth a lost turn: the prompt goes on exactly as it came.
      expect(accepted.statusCode).toBe(200);
      expect(fake.requests.find((request) => request.path.endsWith("/prompt"))!.body.toString("utf8")).toBe(body);
    }, 20_000);

    it("marks the sandbox busy for a command turn as well, without billing it", async () => {
      const started = vi.fn(async () => undefined);
      const ended = vi.fn(async () => undefined);
      memory.deps.onTurnStart = started;
      memory.deps.onTurnEnd = ended;
      fake.reset({ sessions: [{ id: "ses_live", directory: DIRECTORY, settled: true }], nextIds: [] });

      const accepted = await via("POST", "/api/session/ses_live/command", { body: JSON.stringify({ command: "compact" }) });

      expect(accepted.statusCode).toBe(200);
      expect(started).toHaveBeenCalledExactlyOnceWith({ productSessionId: PRODUCT });
      // No billing follows a command, but its turn still ends: the ref count must balance.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await vi.waitFor(() => expect(ended).toHaveBeenCalledExactlyOnceWith({ productSessionId: PRODUCT }));
    });
  });

  describe("sessions the runtime creates", () => {
    it("creates a session in the binding's directory with the forced rules last, and records it", async () => {
      const response = await via("POST", "/api/session", {
        body: JSON.stringify({
          title: "Lab",
          location: { directory: "/other", worktree: "elsewhere" },
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        }),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        data: {
          id: "ses_new1",
          projectID: "proj_test",
          location: { directory: DIRECTORY },
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "deny" },
          ],
        },
      });
      const sent = bodyOf(last());
      expect(sent.location).toEqual({ directory: DIRECTORY });
      expect(sent.permissions).toEqual([
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ]);
      expect(binding()).toMatchObject({ opencodeSessionIds: ["ses_live", "ses_new1"], state: "ready" });
    });

    it("creates a session with only the forced rules when the app sends none", async () => {
      const response = await via("POST", "/api/session", { body: "" });

      expect(response.statusCode).toBe(200);
      expect(bodyOf(last())).toEqual({
        location: { directory: DIRECTORY },
        permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      });
      expect(binding().opencodeSessionIds).toEqual(["ses_live", "ses_new1"]);
    });

    it("answers 400, and records nothing, when the body is not JSON", async () => {
      const response = await via("POST", "/api/session", { body: "not json" });

      expect(response.statusCode).toBe(400);
      expect(fake.requests).toHaveLength(0);
      expect(binding().opencodeSessionIds).toEqual(["ses_live"]);
    });

    it("records nothing when the runtime fails to create the session", async () => {
      // The fake has a fixed stock of ids; a second create in this test gets none.
      const first = await via("POST", "/api/session", { body: "{}" });
      const second = await via("POST", "/api/session", { body: "{}" });
      const third = await via("POST", "/api/session", { body: "{}" });
      const fourth = await via("POST", "/api/session", { body: "{}" });

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(third.statusCode).toBe(200);
      expect(fourth.statusCode).toBe(500);
      expect(binding().opencodeSessionIds).toEqual(["ses_live", "ses_new1", "ses_new2", "ses_forked"]);
    });

    it("records a fork of a bound session, and refuses a fork of any other", async () => {
      fake.reset({ sessions: RUNTIME_STATE.sessions, nextIds: ["ses_forked"] });

      const forked = await via("POST", "/api/session/ses_live/fork", { body: "{}" });
      const foreign = await via("POST", "/api/session/ses_foreign/fork", { body: "{}" });

      expect(forked.json()).toEqual({ data: { id: "ses_forked" } });
      expect(foreign.statusCode).toBe(404);
      expect(binding().opencodeSessionIds).toEqual(["ses_live", "ses_forked"]);
      expect(fake.requests.map((request) => request.path)).toEqual([
        "/api/session/ses_live/fork",
        "/api/session/ses_foreign",
      ]);
    });

    it("imports a transcript into the binding's directory with the forced rules, and records it", async () => {
      const response = await via("POST", "/api/experimental/session/import", {
        body: JSON.stringify({ info: { id: "ses_imported", title: "old", permissions: [] }, messages: [] }),
      });

      expect(response.statusCode).toBe(200);
      const sent = bodyOf(last());
      expect(sent.location).toEqual({ directory: DIRECTORY });
      expect(sent.info).toEqual({
        id: "ses_imported",
        title: "old",
        permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      });
      expect(binding().opencodeSessionIds).toEqual(["ses_live", "ses_imported"]);
    });

    it("keeps the forced rules when the app replaces the permission rules, and leaves other updates untouched", async () => {
      const replaced = await via("PATCH", "/api/session/ses_live", {
        body: '{"permissions":[{"action":"shell","resource":"*","effect":"allow"}]}',
      });
      const renamed = await via("PATCH", "/api/session/ses_live", { body: '{"title":  "New name"}' });

      expect(replaced.statusCode).toBe(204);
      expect(bodyOf(fake.requests[0]).permissions).toEqual([
        { action: "shell", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ]);
      expect(renamed.statusCode).toBe(204);
      expect(fake.requests[1].body.toString("utf8")).toBe('{"title":  "New name"}');
    });

    it("keeps a moved session in the binding's directory", async () => {
      const response = await via("POST", "/api/session/ses_live/move", { body: '{"directory":"/other"}' });

      expect(response.statusCode).toBe(204);
      expect(bodyOf(last()).directory).toBe(DIRECTORY);
    });

    it("forgets a deleted session", async () => {
      const response = await via("DELETE", "/api/session/ses_live");

      expect(response.statusCode).toBe(204);
      expect(binding().opencodeSessionIds).toEqual([]);
      expect(binding().state).toBe("pending");
    });
  });

  describe("streaming", () => {
    it("hands the event stream over as it comes", async () => {
      await listening(async (baseUrl) => {
        const response = await open(baseUrl, "/api/event");
        const chunks: string[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
        await until(() => chunks.join("").includes("server.connected"), "the first frame");
        expect(response.headers["content-type"]).toBe("text/event-stream");

        fake.emit({ type: "session.updated", data: { id: "ses_live" } });
        await until(() => chunks.join("").includes("session.updated"), "the pushed frame");
        expect(chunks.join("")).toBe(
          'data: {"type":"server.connected"}\n\ndata: {"type":"session.updated","data":{"id":"ses_live"}}\n\n',
        );
        response.destroy();
      });
    });

    it("streams a response in pieces instead of waiting for its end", async () => {
      await listening(async (baseUrl) => {
        const response = await open(baseUrl, "/api/slow");
        const first = await new Promise<Buffer>((resolve) => response.once("data", resolve));

        // The first piece arrived while the runtime was still producing the rest.
        expect(first.toString("utf8")).toBe("chunk 1\n");
        expect(response.complete).toBe(false);

        const rest = await new Promise<string>((resolve) => {
          let text = "";
          response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          response.on("end", () => resolve(text));
        });
        expect(rest).toBe("chunk 2\nchunk 3\n");
      });
    });

    it("drops the runtime's work when the browser goes away", async () => {
      await listening(async (baseUrl) => {
        const request = http.request(
          `${baseUrl}${GATEWAY}/api/never`,
          { headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT } },
          () => undefined,
        );
        request.on("error", () => undefined);
        request.end();
        await until(() => fake.requests.length === 1, "the runtime to see the request");

        request.destroy();

        await until(() => last().aborted, "the runtime request to be dropped");
      });
    });

    it("ends an SSE stream cleanly instead of resetting chunked encoding when upstream drops early", async () => {
      fake.intercept = (request, response) => {
        if (request.path !== "/api/event") return false;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"type":"server.connected"}\n\n');
        setTimeout(() => response.socket?.destroy(), 20);
        return true;
      };
      await listening(async (baseUrl) => {
        const response = await open(baseUrl, "/api/event");
        let data = "";
        let errored = false;
        await new Promise<void>((resolve) => {
          response.on("data", (chunk: Buffer) => {
            data += chunk.toString("utf8");
          });
          response.on("error", () => {
            errored = true;
            resolve();
          });
          response.on("end", resolve);
        });
        expect(errored).toBe(false);
        expect(response.complete).toBe(true);
        expect(data).toBe('data: {"type":"server.connected"}\n\n');
      });
    });
  });

  describe("turn settlement and host lifecycle", () => {
    it("closes a completed turn at the next prompt's baseline before the stable polls finish", async () => {
      const settle = vi.spyOn(ledger, "settleCompletedUsage").mockResolvedValue(undefined);
      const session = fake.sessions.find((item) => item.id === "ses_live")!;
      session.manualIdle = true;
      session.idle = 1;
      session.tokens = { input: 10 };
      const app = await buildApp({ ...options, gatewaySettlePollMs: 50 });
      const prompt = () => app.inject({
        method: "POST",
        url: `${GATEWAY}/api/session/ses_live/prompt`,
        headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
        payload: JSON.stringify({ text: "continue" }),
      });
      try {
        expect((await prompt()).statusCode).toBe(200);
        session.tokens = { input: 70 };
        session.idle = 2;
        expect((await prompt()).statusCode).toBe(200);
        session.tokens = { input: 170 };
        session.idle = 3;
        await until(() => settle.mock.calls.length >= 2, "both individual settlements");
        expect(settle.mock.calls.map(([, key, usage]) => [key, usage.tokens])).toEqual([
          ["gateway-turn:ses_live:70", 60],
          ["gateway-turn:ses_live:170", 100],
        ]);
      } finally {
        settle.mockRestore();
        await app.close();
      }
    });

    it("keeps the host running while /api/session/active reports running even if idle timestamp already exceeds startedAt", async () => {
      const events: string[] = [];
      const unreachable = vi.fn(async () => undefined);
      memory.deps.onTurnStart = async ({ productSessionId }) => {
        events.push(`start:${productSessionId}`);
      };
      memory.deps.onTurnEnd = async ({ productSessionId }) => {
        events.push(`end:${productSessionId}`);
      };
      memory.deps.onRuntimeUnreachable = unreachable;

      const session = fake.sessions.find((item) => item.id === "ses_live")!;
      session.manualIdle = true;
      session.running = true;
      session.idle = Date.now() + 60_000;

      options = { ...options, gatewaySettlePollMs: 5 };
      const app = await buildApp(options);
      try {
        const response = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "long tool task" }),
        });
        expect(response.statusCode).toBe(200);

        await until(
          () => fake.requests.filter((r) => r.path === "/api/session/active").length >= 5,
          "multiple active polls while running",
        );
        expect(events).toEqual([`start:${PRODUCT}`]);
        expect(unreachable).not.toHaveBeenCalled();

        session.running = false;
        session.idle = Date.now() + 120_000;
        await until(() => events.includes(`end:${PRODUCT}`), "turn end after active stops running");
        expect(events).toEqual([`start:${PRODUCT}`, `end:${PRODUCT}`]);
        expect(unreachable).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("waits patiently when session tokens are omitted (not_ready) without triggering onRuntimeUnreachable", async () => {
      const events: string[] = [];
      const unreachable = vi.fn(async () => undefined);
      memory.deps.onTurnStart = async ({ productSessionId }) => {
        events.push(`start:${productSessionId}`);
      };
      memory.deps.onTurnEnd = async ({ productSessionId }) => {
        events.push(`end:${productSessionId}`);
      };
      memory.deps.onRuntimeUnreachable = unreachable;

      const session = fake.sessions.find((item) => item.id === "ses_live")!;
      session.manualIdle = true;
      session.omitTokens = true;
      session.running = true;

      options = { ...options, gatewaySettlePollMs: 5 };
      const app = await buildApp(options);
      try {
        const response = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "new session thinking" }),
        });
        expect(response.statusCode).toBe(200);

        // Exceed old SETTLE_MAX_NULL_POLLS=5 without tokens present.
        await until(
          () => fake.requests.filter((r) => r.method === "GET" && r.path === "/api/session/ses_live").length >= 8,
          "more than 5 not_ready polls",
        );
        expect(events).toEqual([`start:${PRODUCT}`]);
        expect(unreachable).not.toHaveBeenCalled();

        session.omitTokens = false;
        session.running = false;
        session.idle = Date.now() + 1;
        await until(() => events.includes(`end:${PRODUCT}`), "turn end once tokens and idle arrive");
        expect(events).toEqual([`start:${PRODUCT}`, `end:${PRODUCT}`]);
        expect(unreachable).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("refreshes expiring runtime access headers on 401 during settlement instead of dropping the sandbox", async () => {
      const events: string[] = [];
      const unreachable = vi.fn(async () => undefined);
      let currentToken = "initial-token";
      let promptAccepted = false;
      memory.deps.runtimeFor = async () => ({
        ...memory.deps.runtime,
        extraHeaders: { "x-access-token": currentToken },
      });
      memory.deps.onTurnStart = async ({ productSessionId }) => {
        events.push(`start:${productSessionId}`);
      };
      memory.deps.onTurnEnd = async ({ productSessionId }) => {
        events.push(`end:${productSessionId}`);
      };
      memory.deps.onRuntimeUnreachable = unreachable;

      const session = fake.sessions.find((item) => item.id === "ses_live")!;
      session.manualIdle = true;
      session.running = true;

      let rejectedStale = 0;
      fake.intercept = (request, response) => {
        if (
          promptAccepted &&
          (request.path === "/api/session/ses_live" || request.path === "/api/session/active") &&
          request.headers["x-access-token"] === "initial-token"
        ) {
          rejectedStale += 1;
          currentToken = "fresh-token";
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "token expired" }));
          return true;
        }
        return false;
      };

      options = { ...options, gatewaySettlePollMs: 5 };
      const app = await buildApp(options);
      try {
        const response = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "refresh token mid-turn" }),
        });
        expect(response.statusCode).toBe(200);
        promptAccepted = true;

        await until(
          () =>
            rejectedStale >= 1 &&
            fake.requests.some(
              (r) => r.path === "/api/session/ses_live" && r.headers["x-access-token"] === "fresh-token",
            ),
          "settlement poll to retry with refreshed access token",
        );
        expect(events).toEqual([`start:${PRODUCT}`]);
        expect(unreachable).not.toHaveBeenCalled();

        session.running = false;
        session.idle = Date.now() + 1;
        await until(() => events.includes(`end:${PRODUCT}`), "turn end after token refresh");
        expect(unreachable).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("exits cleanly without calling onRuntimeUnreachable when the sandbox was intentionally stopped or paused", async () => {
      const events: string[] = [];
      const unreachable = vi.fn(async () => undefined);
      let stopped = false;
      memory.deps.runtimeFor = async () => {
        if (stopped) throw new SandboxStoppedError();
        return memory.deps.runtime;
      };
      memory.deps.onTurnStart = async () => {
        events.push("start");
      };
      memory.deps.onTurnEnd = async () => {
        events.push("end");
      };
      memory.deps.onRuntimeUnreachable = unreachable;

      const session = fake.sessions.find((item) => item.id === "ses_live")!;
      session.manualIdle = true;
      session.running = true;

      let upstreamDown = false;
      fake.intercept = (request, response) => {
        if (upstreamDown && request.method === "GET") {
          response.writeHead(502);
          response.end();
          return true;
        }
        return false;
      };

      options = { ...options, gatewaySettlePollMs: 5 };
      const app = await buildApp(options);
      try {
        const response = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "pause mid-turn" }),
        });
        expect(response.statusCode).toBe(200);

        stopped = true;
        upstreamDown = true;
        await until(() => events.includes("end"), "turn end when runtimeFor reports stopped");
        expect(events).toEqual(["start", "end"]);
        expect(unreachable).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("tolerates transient unreachable polls below the threshold and notifies on sustained unreachable", async () => {
      const events: string[] = [];
      const unreachable = vi.fn(async () => undefined);
      memory.deps.onTurnStart = async () => {
        events.push("start");
      };
      memory.deps.onTurnEnd = async () => {
        events.push("end");
      };
      memory.deps.onRuntimeUnreachable = unreachable;

      const session = fake.sessions.find((item) => item.id === "ses_live")!;
      session.manualIdle = true;
      session.running = true;

      let promptStarted = false;
      let droppedPolls = 0;
      fake.intercept = (request, response) => {
        if (promptStarted && request.method === "GET" && request.path === "/api/session/ses_live" && droppedPolls < 6) {
          droppedPolls += 1;
          response.writeHead(502);
          response.end();
          return true;
        }
        return false;
      };

      options = { ...options, gatewaySettlePollMs: 2 };
      const app = await buildApp(options);
      try {
        const first = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "transient blip" }),
        });
        expect(first.statusCode).toBe(200);
        promptStarted = true;

        await until(() => droppedPolls === 6, "6 transient 502 polls");
        session.running = false;
        session.idle = Date.now() + 1;
        await until(() => events.includes("end"), "turn end after recovery");
        expect(unreachable).not.toHaveBeenCalled();

        // Now sustain unreachable past 15 polls: must call onRuntimeUnreachable and end turn.
        events.length = 0;
        let sustainedStarted = false;
        let sustainedDrops = 0;
        session.running = true;
        session.idle = 0;
        fake.intercept = (request, response) => {
          if (sustainedStarted && request.method === "GET" && request.path === "/api/session/ses_live") {
            sustainedDrops += 1;
            response.writeHead(502);
            response.end();
            return true;
          }
          return false;
        };

        const second = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "permanent outage" }),
        });
        expect(second.statusCode).toBe(200);
        sustainedStarted = true;

        await until(() => events.includes("end"), "turn end after sustained unreachable");
        expect(sustainedDrops).toBeGreaterThanOrEqual(15);
        expect(unreachable).toHaveBeenCalledTimes(1);
        expect(unreachable).toHaveBeenCalledWith(expect.objectContaining({ productSessionId: PRODUCT }));
      } finally {
        await app.close();
      }
    });

    it("ref-counts overlapping turns on the same product session before calling onTurnEnd", async () => {
      const events: string[] = [];
      memory.deps.onTurnStart = async ({ productSessionId }) => {
        events.push(`start:${productSessionId}`);
      };
      memory.deps.onTurnEnd = async ({ productSessionId }) => {
        events.push(`end:${productSessionId}`);
      };
      await memory.runtimeSessions.updateSessionIds(binding().id, () => ["ses_live", "ses_child"]);

      const parent = fake.sessions.find((item) => item.id === "ses_live")!;
      const child = fake.sessions.find((item) => item.id === "ses_child")!;
      parent.manualIdle = true;
      parent.running = true;
      child.manualIdle = true;
      child.running = true;

      options = { ...options, gatewaySettlePollMs: 5 };
      const app = await buildApp(options);
      try {
        const p1 = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_live/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "turn 1" }),
        });
        const p2 = await app.inject({
          method: "POST",
          url: `${GATEWAY}/api/session/ses_child/prompt`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT, "content-type": "application/json" },
          payload: JSON.stringify({ text: "turn 2" }),
        });
        expect(p1.statusCode).toBe(200);
        expect(p2.statusCode).toBe(200);
        expect(events).toEqual([`start:${PRODUCT}`]);

        parent.running = false;
        parent.idle = Date.now() + 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(events).toEqual([`start:${PRODUCT}`]);

        child.running = false;
        child.idle = Date.now() + 1;
        await until(() => events.includes(`end:${PRODUCT}`), "turn end only after both active turns settle");
        expect(events).toEqual([`start:${PRODUCT}`, `end:${PRODUCT}`]);
      } finally {
        await app.close();
      }
    });

    it("returns 410 sandbox_stopped instead of 502/onRuntimeUnreachable when a socket fails mid-release", async () => {
      const unreachable = vi.fn(async () => undefined);
      let stopped = false;
      memory.deps.runtimeFor = async () => {
        if (stopped) throw new SandboxStoppedError();
        return memory.deps.runtime;
      };
      memory.deps.onRuntimeUnreachable = unreachable;

      fake.intercept = (request, response) => {
        if (request.path === "/api/session/ses_live/message") {
          stopped = true;
          response.socket?.destroy();
          return true;
        }
        return false;
      };

      const app = await buildApp(options);
      try {
        const response = await app.inject({
          method: "GET",
          url: `${GATEWAY}/api/session/ses_live/message`,
          headers: { cookie: cookieFor(alice), "x-innoscale-session": PRODUCT },
        });
        expect(response.statusCode).toBe(410);
        expect(response.json()).toMatchObject({ code: "sandbox_stopped" });
        expect(unreachable).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });
});

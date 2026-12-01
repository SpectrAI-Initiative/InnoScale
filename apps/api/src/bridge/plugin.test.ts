import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { getTableName } from "drizzle-orm";
// `frontend-ai` resolves to the root app's copy of `ai` (see vitest.config.ts):
// the one the browser bundles. The bridge must stay wire-compatible with it
// even though apps/api itself resolves a newer version.
import * as frontendSdk from "frontend-ai";
import { parseJsonEventStream } from "frontend-ai-provider-utils";
import type { UIMessageChunk } from "ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { workspaces } from "@/lib/db/schema";
import type { AuthContext } from "@/types/auth";
import { buildApp as buildApi } from "../app";
import { loadConfig } from "../config";
import { OpenCodeClient } from "../opencode/client";
import { OpenCodeEventHub } from "../opencode/event-hub";

// In-memory stand-in for the tables the bridge touches.
const dbMocks = vi.hoisted(() => ({ rows: new Map<string, Array<Record<string, unknown>>>() }));

vi.mock("@/lib/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const rows = (table: unknown) => {
    const name = getTableName(table as never);
    let list = dbMocks.rows.get(name);
    if (!list) {
      list = [];
      dbMocks.rows.set(name, list);
    }
    return list;
  };
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () => Object.assign([...rows(table)], { limit: async () => rows(table).slice(0, 1) }),
        }),
      }),
      insert: (table: unknown) => ({
        values: (row: Record<string, unknown>) => {
          rows(table).push(row);
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            const all = rows(table);
            if (all.length > 0) Object.assign(all[all.length - 1], patch);
          },
        }),
      }),
    },
  };
});

vi.mock("@/lib/auth/session-context", () => ({
  getAuthContextFromToken: vi.fn(async (token: string | null): Promise<AuthContext | null> =>
    token
      ? {
          user: {
            id: "user-1",
            email: "user@example.com",
            name: "User",
            role: "user",
            isActive: true,
            lastLoginAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          session: { id: "session-1", expiresAt: "2099-01-01T00:00:00.000Z" },
          token,
        }
      : null,
  ),
}));

interface FakeSession {
  id: string;
  directory: string;
  active: boolean;
  log: Array<{ seq: number; event: Record<string, unknown> }>;
  listeners: Set<ServerResponse>;
  /** A turn is already in progress and continues as soon as a log reader attaches. */
  runOnAttach: boolean;
}

interface RecordedCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
  directory: string | undefined;
}

function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
    });
  });
}

/** The handful of OpenCode 2.1.4 routes the bridge uses, with a scripted turn. */
class FakeOpenCode {
  readonly calls: RecordedCall[] = [];
  readonly sessions = new Map<string, FakeSession>();
  readonly imports: Array<{ info: Record<string, unknown>; messages: unknown[] }> = [];
  private readonly feed = new Set<ServerResponse>();
  private seq = 0;
  private counter = 0;
  private server: Server | null = null;
  baseUrl = "";
  script: "text" | "tool" = "text";
  /** New sessions are busy, and a turn runs as soon as a log reader attaches. */
  attachOnCreate = false;
  /** Pause between the events of a slow turn. */
  stepDelayMs = 5;

  async start(): Promise<void> {
    const server = createServer((request, response) => void this.handle(request, response));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    for (const response of this.feed) response.end();
    for (const session of this.sessions.values()) for (const listener of session.listeners) listener.end();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  reset(): void {
    this.calls.length = 0;
    this.imports.length = 0;
    this.sessions.clear();
    this.script = "text";
    this.attachOnCreate = false;
    this.stepDelayMs = 5;
  }

  private createSession(directory: string, id?: string): FakeSession {
    this.counter += 1;
    const session: FakeSession = {
      id: id ?? `ses_${this.counter}`,
      directory,
      active: false,
      log: [],
      listeners: new Set(),
      runOnAttach: false,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  /** A session whose turn was prompted by an earlier request and is still running. */
  seedRunning(id: string, directory: string): void {
    const session = this.createSession(directory, id);
    session.active = true;
    session.runOnAttach = true;
  }

  private envelope(session: FakeSession, type: string, data: Record<string, unknown>) {
    this.seq += 1;
    return {
      id: `evt_${this.seq}`,
      created: Date.now(),
      type,
      durable: { aggregateID: session.id, seq: this.seq, version: 1 },
      data: { sessionID: session.id, ...data },
    };
  }

  private emitDurable(session: FakeSession, type: string, data: Record<string, unknown>) {
    const event = this.envelope(session, type, data);
    session.log.push({ seq: this.seq, event });
    for (const listener of session.listeners) listener.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  private emitLive(type: string, data: Record<string, unknown>) {
    const event = { id: "evt_live", created: Date.now(), type, data };
    for (const client of this.feed) client.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  /** Runs a scripted turn. `slow` emits the events one by one, like a real run. */
  private runTurn(session: FakeSession, options: { slow?: boolean } = {}) {
    session.active = true;
    const step = { assistantMessageID: "msg_a" };
    const tool = { ...step, id: "call_1" };
    const steps: Array<() => void> = [
      () => this.emitDurable(session, "session.execution.started", {}),
      () => this.emitDurable(session, "session.step.started", step),
      () => this.emitLive("session.text.delta", { sessionID: session.id, assistantMessageID: "msg_a", ordinal: 0, delta: "Hello " }),
      () => this.emitDurable(session, "session.text.started", { ...step, ordinal: 0 }),
      () => this.emitDurable(session, "session.text.ended", { ...step, ordinal: 0, text: "Hello from the runtime" }),
      () => this.emitDurable(session, "session.step.ended", step),
      () => this.emitDurable(session, "session.tool.input.started", { ...tool, name: "shell" }),
      () => this.emitDurable(session, "session.tool.called", { ...tool, input: { command: "ls" } }),
      () => this.emitDurable(session, "session.tool.success", { ...tool, content: [{ type: "text", text: "notes.md" }], metadata: { exit: 0 } }),
      () => this.emitDurable(session, "session.execution.succeeded", {}),
    ];
    const toolStart = 6;
    const toolEnd = 9;
    const run = (index: number) => {
      if (index >= steps.length) {
        session.active = false;
        return;
      }
      const inTool = index >= toolStart && index < toolEnd;
      if (this.script === "tool" || !inTool) steps[index]();
      if (options.slow) setTimeout(() => run(index + 1), this.stepDelayMs);
      else run(index + 1);
    };
    run(0);
  }

  private openLog(session: FakeSession, after: number, response: ServerResponse) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const entry of session.log) {
      if (entry.seq > after) response.write(`data: ${JSON.stringify(entry.event)}\n\n`);
    }
    response.write(`data: ${JSON.stringify({ type: "log.synced", aggregateID: session.id, seq: this.seq })}\n\n`);
    session.listeners.add(response);
    response.on("close", () => session.listeners.delete(response));
    if (this.attachOnCreate || session.runOnAttach) setImmediate(() => this.runTurn(session, { slow: true }));
  }

  private handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://fake.local");
    const send = (status: number, body?: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body === undefined ? "" : JSON.stringify(body));
    };
    const expected = `Basic ${Buffer.from("opencode:pw").toString("base64")}`;
    if (request.headers.authorization !== expected) {
      send(401, { error: "unauthorized" });
      return;
    }

    void readBody(request).then((body) => {
      const directory = request.headers["x-opencode-directory"];
      this.calls.push({ method: request.method ?? "", path: url.pathname + url.search, body, directory: Array.isArray(directory) ? directory[0] : directory });
      const sessionRoute = /^\/api\/(?:experimental\/)?session\/([^/]+)(\/.*)?$/.exec(url.pathname);

      if (request.method === "POST" && url.pathname === "/api/session") {
        const session = this.createSession(String(body.location && (body.location as Record<string, unknown>).directory));
        session.active = this.attachOnCreate;
        send(200, { data: { id: session.id, projectID: "prj_1", directory: session.directory } });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/experimental/session/import") {
        this.imports.push({ info: body.info as Record<string, unknown>, messages: body.messages as unknown[] });
        const info = body.info as { id: string; location: { directory: string } };
        this.createSession(info.location.directory, info.id);
        send(200, { data: { id: info.id, projectID: "prj_1" } });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/session/active") {
        const active = Object.fromEntries([...this.sessions.values()].filter((s) => s.active).map((s) => [s.id, { type: "running" }]));
        send(200, { data: active });
        return;
      }
      if (sessionRoute) {
        const session = this.sessions.get(sessionRoute[1]);
        if (!session) {
          send(404, {});
          return;
        }
        const rest = sessionRoute[2] ?? "";
        if (request.method === "POST" && rest === "/model") {
          response.writeHead(204);
          response.end();
          return;
        }
        if (request.method === "POST" && rest === "/prompt") {
          // Paced when a test raised stepDelayMs, so a turn can be interrupted mid-run.
          setImmediate(() => this.runTurn(session, { slow: this.stepDelayMs > 5 }));
          send(200, { data: { id: "msg_user", type: "user", payload: { text: body.text }, delivery: "queue" } });
          return;
        }
        if (request.method === "POST" && rest === "/interrupt") {
          session.active = false;
          session.runOnAttach = false;
          send(200, { interrupted: true });
          return;
        }
        if (request.method === "GET" && rest === "/form") {
          send(200, { data: [] });
          return;
        }
        if (request.method === "GET" && rest === "/log") {
          this.openLog(session, Number(url.searchParams.get("after") ?? "0"), response);
          return;
        }
      }
      if (request.method === "GET" && url.pathname === "/api/event") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"type":"server.connected","data":{}}\n\n');
        this.feed.add(response);
        response.on("close", () => this.feed.delete(response));
        return;
      }
      send(404, {});
    });
  }
}

const fake = new FakeOpenCode();
let workspaceDir = "";
let config: ReturnType<typeof loadConfig>;
const apps: Array<{ close: () => Promise<void> }> = [];

function user(text: string) {
  return { id: `u-${text}`, role: "user", parts: [{ type: "text", text }] };
}

function assistant(text: string) {
  return { id: `a-${text}`, role: "assistant", parts: [{ type: "text", text }] };
}

function payload(messages: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    messages,
    workspaceId: "ws-1",
    cwd: workspaceDir,
    sessionCreatedAt: "2026-06-01T10:00:00.000Z",
    llmProvider: "deepseek",
    llmModel: "deepseek-v4.1-flash",
    ...overrides,
  };
}

const COOKIE = { cookie: "INNOSCALE_session=token-1", "content-type": "application/json" };

async function post(body: unknown, headers: Record<string, string> = COOKIE) {
  const app = await buildApp(body);
  return app.inject({ method: "POST", url: "/bridge/agent", headers, payload: JSON.stringify(body) });
}

/** Each test gets its own app wired to the fake runtime with a fresh event hub. */
async function buildApp(body: unknown) {
  // Distinct sessions per app: the body's session key is used by the mutex only.
  void body;
  const client = new OpenCodeClient({ baseUrl: fake.baseUrl, password: "pw" });
  const hub = new OpenCodeEventHub(client, { info: () => undefined, warn: () => undefined });
  const app = await buildApi({
    config,
    logger: false,
    bridgeDeps: { client, hub, idleMs: 60_000 },
  });
  apps.push(app);
  return app;
}

/**
 * Sends a request over a real socket and returns a handle that yields the
 * streamed chunks; `destroy()` drops the connection like a stop button does.
 */
async function openStream(body: unknown) {
  const app = await buildApp(body);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("no app address");
  const request = (await import("node:http")).request({
    host: "127.0.0.1",
    port: address.port,
    method: "POST",
    path: "/bridge/agent",
    headers: COOKIE,
  });
  const responsePromise = new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });
  request.end(JSON.stringify(body));
  const response = await responsePromise;
  return {
    response,
    /** Resolves once the response has streamed at least `count` chunks. */
    async waitFor(count: number, timeoutMs = 5_000): Promise<string> {
      let buffered = "";
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`only received ${buffered.split("\n\n").length - 1} chunks`)), timeoutMs);
        response.on("data", (chunk: Buffer) => {
          buffered += chunk.toString("utf8");
          if (buffered.split("\n\n").filter((frame) => frame.trim()).length >= count) {
            clearTimeout(timer);
            resolve(buffered);
          }
        });
        response.on("error", reject);
      });
    },
    destroy(): void {
      request.destroy();
    },
  };
}

/** Parses the SSE body into the UI message chunks the chat UI consumes. */
function chunks(body: string): Array<Record<string, unknown>> {
  return body
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((frame) => frame && frame !== "[DONE]")
    .map((frame) => JSON.parse(frame) as Record<string, unknown>);
}

/**
 * Replays the chat UI's own pipeline on a bridge response: parse SSE, validate
 * every chunk against the SDK schema the frontend bundles, then fold the
 * chunks into messages. The frontend drops chunks that fail validation, so a
 * protocol mismatch would show up as missing content rather than an error —
 * hence the callers assert on what was assembled.
 *
 * `sdk` is the root app's copy of `ai`, the one the browser actually runs.
 */
async function asFrontendMessages(body: string): Promise<Array<{ id: string; role: string; parts: Array<Record<string, unknown>> }>> {
  const encoder = new TextEncoder();
  const raw = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of body.split("\n\n")) {
        if (frame.trim()) controller.enqueue(encoder.encode(`${frame}\n\n`));
      }
      controller.close();
    },
  });
  // Same pipeline as agent-stream-manager.ts in the Next app.
  const validated = parseJsonEventStream({
    stream: raw,
    schema: frontendSdk.uiMessageChunkSchema,
  }).pipeThrough(
    new TransformStream<{ success: boolean; value?: unknown }, unknown>({
      transform(chunk, controller) {
        if (chunk.success) controller.enqueue(chunk.value);
      },
    }),
  );
  const messages: Array<{ id: string; role: string; parts: Array<Record<string, unknown>> }> = [];
  for await (const message of frontendSdk.readUIMessageStream({
    stream: validated as ReadableStream<UIMessageChunk>,
  }) as AsyncIterable<{ id: string; role: string; parts: Array<Record<string, unknown>> }>) {
    const index = messages.findIndex((existing) => existing.id === message.id);
    if (index >= 0) messages[index] = message;
    else messages.push(message);
  }
  return messages;
}

/** Concatenated text of a message's text parts. */
function textOf(message: { parts: Array<Record<string, unknown>> }): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => String(part.text))
    .join("");
}

/** No part is left mid-stream (the UI would scrub those as "Stopped"). */
function allPartsDone(message: { parts: Array<Record<string, unknown>> }): boolean {
  return message.parts.every((part) => {
    const type = String(part.type);
    if (type === "step-start" || type === "step-finish") return true;
    if (type.startsWith("tool-")) return part.state === "output-available" || part.state === "output-error";
    return part.state === "done";
  });
}

function mappingRows(): Array<Record<string, unknown>> {
  return dbMocks.rows.get("agent_runtime_sessions") ?? [];
}

beforeAll(async () => {
  await fake.start();
  workspaceDir = mkdtempSync(path.join(tmpdir(), "innoscale-bridge-"));
  config = loadConfig({
    AGENT_RUNTIME: "opencode",
    OPENCODE_PASSWORD: "pw",
    RELAY_KEY: "relay",
    DEEPSEEK_API_KEY: "sk-test",
  });
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await fake.stop();
  rmSync(workspaceDir, { recursive: true, force: true });
});

beforeEach(() => {
  dbMocks.rows.clear();
  dbMocks.rows.set(getTableName(workspaces), [{ folderPath: workspaceDir }]);
  fake.reset();
});

describe("POST /bridge/agent", () => {
  it("runs a new turn on the runtime and streams it in the chat UI's format", async () => {
    const response = await post(payload([user("hi")]));

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.headers["x-vercel-ai-ui-message-stream"]).toBe("v1");
    expect(response.body.trimEnd().endsWith("data: [DONE]")).toBe(true);

    const events = chunks(response.body);
    expect(events[0]).toMatchObject({ type: "start" });
    expect(events.at(-1)).toEqual({ type: "finish", finishReason: "stop" });

    // What the browser ends up displaying, rebuilt with its own SDK.
    const messages = await asFrontendMessages(response.body);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(messages[0].parts.map((part) => part.type)).toEqual(["step-start", "text"]);
    expect(textOf(messages[0])).toBe("Hello from the runtime");
    expect(allPartsDone(messages[0])).toBe(true);

    const create = fake.calls.find((call) => call.path === "/api/session");
    expect(create?.directory).toBe(workspaceDir);
    expect(create?.body).toMatchObject({
      agent: "build",
      model: { providerID: "innoscale", id: "deepseek-v4.1-flash" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "question", resource: "*", effect: "deny" }],
    });
    expect(fake.calls.find((call) => call.path.endsWith("/prompt"))?.body.text).toBe("hi");

    expect(mappingRows()).toHaveLength(1);
    expect(mappingRows()[0]).toMatchObject({
      productSessionKey: "2026-06-01T10:00:00.000Z",
      workspaceId: "ws-1",
      ownerUserId: "user-1",
      opencodeSessionId: "ses_1",
      turnCount: 1,
    });
  });

  it("shows tool calls with the legacy card shapes", async () => {
    fake.script = "tool";
    const response = await post(payload([user("list files")]));

    const events = chunks(response.body);
    expect(events).toContainEqual({ type: "tool-input-start", toolCallId: "call_1", toolName: "bash" });
    expect(events).toContainEqual({ type: "tool-output-available", toolCallId: "call_1", output: { stdout: "notes.md", stderr: "", exitCode: 0 } });

    const [message] = await asFrontendMessages(response.body);

    // The legacy bash card reads exactly these fields.
    const tool = message.parts.find((part) => part.type === "tool-bash") as Record<string, unknown>;
    expect(tool.toolCallId).toBe("call_1");
    expect(tool.state).toBe("output-available");
    expect(tool.input).toEqual({ command: "ls" });
    expect(tool.output).toEqual({ stdout: "notes.md", stderr: "", exitCode: 0 });

    // Never ends on a tool call: the UI would keep sending "continue".
    const last = message.parts.at(-1) as Record<string, unknown>;
    expect(last.type).toBe("text");
    expect(textOf(message)).toBe("Hello from the runtime");
    expect(allPartsDone(message)).toBe(true);
  });

  it("imports the visible history before continuing a conversation from before the switch", async () => {
    const response = await post(payload([user("q1"), assistant("a1"), user("q2"), assistant("a2"), user("q3")]));

    expect(response.statusCode).toBe(200);
    expect(fake.imports).toHaveLength(1);
    const imported = fake.imports[0];
    expect(imported.info).toMatchObject({ projectID: "prj_1", agent: "build", location: { directory: workspaceDir } });
    const textOf = (message: unknown) =>
      "text" in (message as object)
        ? (message as { text: string }).text
        : ((message as { content: Array<{ text: string }> }).content[0].text);
    expect(imported.messages.map(textOf)).toEqual(["q1", "a1", "q2", "a2"]);
    expect(fake.calls.find((call) => call.path.endsWith("/prompt"))?.body.text).toBe("q3");
    expect(mappingRows()[0]).toMatchObject({ opencodeSessionId: imported.info.id, turnCount: 3 });
  });

  it("attaches to a running turn instead of prompting a second time", async () => {
    fake.attachOnCreate = true;
    // The UI retried while the very first turn was still running.
    const response = await post(payload([user("first")]));

    expect(response.statusCode).toBe(200);
    expect(fake.calls.some((call) => call.path.endsWith("/prompt"))).toBe(false);
    const text = chunks(response.body)
      .filter((event) => event.type === "text-delta")
      .map((event) => String(event.delta))
      .join("");
    expect(text).toBe("Hello from the runtime");
    // Attaching does not consume a turn: the run was already counted when it was prompted.
    expect(mappingRows()[0]).toMatchObject({ turnCount: 0 });
  });

  it("attaches instead of rebuilding when the UI retried after a dropped stream", async () => {
    // The previous request prompted turn 1; its stream failed on the browser side
    // and the UI dropped the half-finished assistant message before retrying.
    dbMocks.rows.set("agent_runtime_sessions", [
      {
        id: "map-1",
        productSessionKey: "2026-06-01T10:00:00.000Z",
        workspaceId: "ws-1",
        ownerUserId: "user-1",
        runtime: "opencode",
        opencodeSessionId: "ses_1",
        runtimeId: "sidecar-local",
        runtimePin: "2.1.4",
        turnCount: 1,
        lastEventSeq: "0",
        state: "ready",
      },
    ]);
    fake.seedRunning("ses_1", workspaceDir);

    const response = await post(payload([user("q1"), user("继续")]));

    expect(response.statusCode).toBe(200);
    expect(fake.imports).toHaveLength(0);
    expect(fake.calls.some((call) => call.path === "/api/session")).toBe(false);
    expect(fake.calls.some((call) => call.path.endsWith("/prompt"))).toBe(false);
    expect(mappingRows()[0]).toMatchObject({ opencodeSessionId: "ses_1", turnCount: 1 });
  });

  it("interrupts the run promptly when the browser disconnects", async () => {
    // A slow turn (~2s) so the connection can be dropped while it is running.
    fake.stepDelayMs = 200;
    const stream = await openStream(payload([user("long running")]));
    // start + execution.started + step.started: the run is now in progress.
    await stream.waitFor(4);

    const started = Date.now();
    stream.destroy();
    // The turn must end through the abort signal, not by waiting for the run.
    await vi.waitFor(
      () => expect(fake.calls.some((call) => call.path.endsWith("/interrupt"))).toBe(true),
      { timeout: 2_000, interval: 20 },
    );
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("rejects unauthenticated and unsupported requests", async () => {
    const anonymous = await post(payload([user("hi")]), { "content-type": "application/json" });
    expect(anonymous.statusCode).toBe(401);

    const skill = await post(payload([user("hi")], { skillId: "skill-1" }));
    expect(skill.statusCode).toBe(400);
    expect(skill.json().error).toContain("context");

    const noKey = await post(payload([user("hi")], { sessionCreatedAt: undefined }));
    expect(noKey.statusCode).toBe(400);

    const outside = await post(payload([user("hi")], { cwd: path.join(tmpdir(), "elsewhere") }));
    expect(outside.statusCode).toBe(403);
  });

  it("answers 502 instead of falling back when the runtime is unreachable", async () => {
    const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:9", password: "pw" });
    const hub = new OpenCodeEventHub(client, { info: () => undefined, warn: () => undefined });
    const app = await buildApi({ config, logger: false, bridgeDeps: { client, hub } });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/bridge/agent",
      headers: COOKIE,
      payload: JSON.stringify(payload([user("hi")])),
    });

    expect(response.statusCode).toBe(502);
  });
});

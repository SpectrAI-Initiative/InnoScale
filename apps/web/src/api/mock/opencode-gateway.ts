/**
 * Mock of the OpenCode side behind the Agent Gateway (contract with the control
 * plane). The Gateway proxies OpenCode's own HTTP + SSE surface under
 * `/api/opencode/*`; this file plays the OpenCode server inside the sandbox so
 * the official App has something real to talk to:
 *
 *   GET  /api/opencode/global/health
 *   GET  /api/opencode/global/event                     SSE, all sessions
 *   GET  /api/opencode/session/:id
 *   GET  /api/opencode/session/:id/message
 *   POST /api/opencode/session/:id/prompt               accepted at once; the reply arrives as events
 *   POST /api/opencode/session/:id/abort
 *   POST /api/opencode/permission/:id/reply             once | always | reject
 *
 * Route names and payload shapes follow the OpenCode API the official App
 * consumes. They are a representative subset, to be aligned with the real pin
 * once the Gateway exists.
 *
 * Whether a request may reach this "sandbox" at all (session cookie, Billing,
 * running sandbox) is decided by the caller through `access`, as the real
 * Gateway does before forwarding anything.
 */
import { MOCK_RUNTIME_PIN } from "./fixtures";
import { randomId } from "./ids";
import { createFrameQueue, sseEvent, type FrameQueue } from "./sse";
import type { MockScheduler } from "./scheduler";
import type { MockRequest, MockResponse } from "./types";
import { decodeLenient } from "./url";

/** The control-plane side of the mock decides this before a request is forwarded. */
export type GatewayAccess =
  | { allowed: true }
  | { allowed: false; status: number; body: unknown }
  | { allowed: false; hangup: true };

export interface MockGatewayOptions {
  now: () => number;
  scheduler: MockScheduler;
  access: (sessionId: string | null) => GatewayAccess;
}

export interface MockTextPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "text";
  text: string;
}

export interface MockReasoningPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "reasoning";
  text: string;
  time: { start: number; end: number | null };
}

export interface MockToolPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "tool";
  callID: string;
  tool: string;
  state: {
    status: "pending" | "running" | "completed" | "error";
    input?: Record<string, unknown>;
    output?: string;
    title?: string;
    error?: string;
    time: { start: number | null; end: number | null };
    metadata: Record<string, unknown>;
  };
}

export type MockPart = MockTextPart | MockReasoningPart | MockToolPart;

export interface MockUserMessage {
  id: string;
  sessionID: string;
  role: "user";
  time: { created: number; completed: number };
  parts: Array<{ id: string; type: "text"; text: string }>;
}

export interface MockAssistantMessage {
  id: string;
  sessionID: string;
  role: "assistant";
  time: { created: number; completed: number | null };
  modelID: string;
  providerID: string;
  mode: "build";
  agent: string;
  path: { cwd: string; root: string };
  summary: false;
  error: { name: string; data?: string } | null;
  parts: MockPart[];
}

export type MockMessage = MockUserMessage | MockAssistantMessage;

interface MockSessionInfo {
  id: string;
  projectID: string;
  directory: string;
  title: string;
  version: string;
  time: { created: number; updated: number };
}

interface Run {
  sessionId: string;
  message: MockAssistantMessage;
  timers: unknown[];
  cancelled: boolean;
  /** Runs `callback` on the mock clock, unless the run was cancelled first. */
  after(ms: number, callback: () => void): void;
  /** Continues the turn once the user allowed the tool. */
  grant(part: MockToolPart): void;
  /** Continues the turn once the user rejected the tool. */
  deny(part: MockToolPart): void;
}

interface PendingPermission {
  id: string;
  sessionId: string;
  run: Run;
  part: MockToolPart;
  createdAt: number;
}

const DIRECTORY = "/data/workspaces/钙钛矿稳定性";
const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/** The one conversation the mock knows how to run. */
const TOOL = {
  name: "bash",
  command: "ls -la",
  description: "列出当前目录的文件",
  output: [
    "total 8",
    "drwxr-xr-x  5 user staff  160 Dec  3 10:02 .",
    "drwxr-xr-x  9 user staff  288 Dec  2 18:40 ..",
    "-rw-r--r--  1 user staff  612 Dec  3 10:02 README.md",
    "drwxr-xr-x  5 user staff  160 Dec  3 10:02 src",
    "-rw-r--r--  1 user staff  420 Dec  3 10:02 package.json",
  ].join("\n"),
};
const REASONING = "用户想看看当前目录里有什么。我先用 bash 列出文件，再把结果整理给他。";
const ANSWER =
  "当前目录里有 `README.md`、`src/` 目录和 `package.json`。README 介绍了项目的目标，`src/` 下是源码。需要我打开其中某个文件看看吗？";
const REJECTED_ANSWER = "好的，我没有执行这个命令。如果允许之后再试，或者换个方式，告诉我就行。";

/** Delays of the scripted reply, in milliseconds of mock time. */
const STEP = {
  reasonStart: 200,
  reasonChunk: 40,
  reasonChunkLength: 6,
  reasonToTool: 150,
  toolToAsk: 200,
  toolRunning: 500,
  toolToAnswer: 300,
  answerChunk: 60,
  answerChunkLength: 8,
};

function json(status: number, body: unknown): MockResponse {
  return { status, headers: { "Content-Type": "application/json" }, body };
}

/** Past exchange shown when a session opens, so the App has history to render. "Agent 3" starts empty. */
function seededTranscript(sessionId: string, now: () => number): MockMessage[] {
  if (/_3$/.test(sessionId)) return [];
  const created = now() - 3_600_000;
  const answerId = randomId("msg");
  return [
    {
      id: randomId("msg"),
      sessionID: sessionId,
      role: "user",
      time: { created, completed: created },
      parts: [{ id: randomId("msg"), type: "text", text: "这个项目是做什么的？" }],
    },
    {
      id: answerId,
      sessionID: sessionId,
      role: "assistant",
      time: { created: created + 800, completed: created + 9_400 },
      modelID: "mock-model",
      providerID: "innoscale",
      mode: "build",
      agent: "build",
      path: { cwd: DIRECTORY, root: DIRECTORY },
      summary: false,
      error: null,
      parts: [
        { id: randomId("prt"), sessionID: sessionId, messageID: answerId, type: "text", text: "我先读一下 README。" },
        {
          id: randomId("prt"),
          sessionID: sessionId,
          messageID: answerId,
          type: "tool",
          callID: randomId("call"),
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "README.md" },
            output:
              "# 钙钛矿稳定性\n\n研究钙钛矿太阳能电池在湿热条件下的长期稳定性。\n\n- `experiments/` 实验数据\n- `notes/` 文献笔记",
            title: "README.md",
            time: { start: created + 900, end: created + 1_500 },
            metadata: {},
          },
        },
        {
          id: randomId("prt"),
          sessionID: sessionId,
          messageID: answerId,
          type: "text",
          text: "根据 README，这个项目研究钙钛矿太阳能电池在湿热条件下的长期稳定性，数据在 `experiments/`，文献笔记在 `notes/`。",
        },
      ],
    },
  ];
}

function firstText(body: unknown): string | null {
  const parts = (body as { parts?: Array<{ type?: string; text?: unknown }> } | null)?.parts;
  const text = parts?.find((part) => part.type === "text")?.text;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

/** The `permission.asked` event of a question the user has not answered yet. */
function askedEvent(pending: PendingPermission) {
  return {
    id: pending.id,
    sessionID: pending.sessionId,
    permission: TOOL.name,
    title: TOOL.command,
    metadata: { command: TOOL.command, description: TOOL.description },
    time: { created: pending.createdAt },
    always: true,
  };
}

/** The `permission.updated` event that closes a question, whatever closed it. */
function answeredEvent(pending: PendingPermission, response: string, at: number) {
  return {
    ...askedEvent(pending),
    response,
    time: { created: pending.createdAt, updated: at },
  };
}

export function createMockGateway(options: MockGatewayOptions) {
  const { now, scheduler, access } = options;
  const transcripts = new Map<string, MockMessage[]>();
  const subscribers = new Set<FrameQueue>();
  const runs = new Map<string, Run>();
  const pendingPermissions = new Map<string, PendingPermission>();
  /** Tools the user answered "always" to, per session. */
  const alwaysAllowed = new Map<string, Set<string>>();
  let partCounter = 0;

  function emit(type: string, payload: unknown): void {
    const frame = sseEvent(type, payload);
    for (const queue of subscribers) queue.push(frame);
  }

  function guard(sessionId: string | null): MockResponse | null {
    const decision = access(sessionId);
    if (decision.allowed) return null;
    if ("hangup" in decision) return { status: 0, headers: {}, hangup: true };
    return json(decision.status, decision.body);
  }

  function transcript(sessionId: string): MockMessage[] {
    let value = transcripts.get(sessionId);
    if (!value) {
      value = seededTranscript(sessionId, now);
      transcripts.set(sessionId, value);
    }
    return value;
  }

  function sessionInfo(sessionId: string): MockSessionInfo {
    const created = now() - 86_400_000;
    return {
      id: sessionId,
      projectID: "mock",
      directory: DIRECTORY,
      title: "Mock session",
      version: MOCK_RUNTIME_PIN,
      time: { created, updated: created },
    };
  }

  /** Ends a turn with a streamed text answer. */
  function streamAnswer(run: Run, answer: string): void {
    const part: MockTextPart = {
      id: `prt_${++partCounter}`,
      sessionID: run.sessionId,
      messageID: run.message.id,
      type: "text",
      text: "",
    };
    run.message.parts.push(part);
    let shown = 0;
    const tick = () => {
      shown = Math.min(answer.length, shown + STEP.answerChunkLength);
      part.text = answer.slice(0, shown);
      emit("message.part.updated", { part });
      if (shown < answer.length) run.after(STEP.answerChunk, tick);
      else run.after(STEP.answerChunk, () => finish(run));
    };
    tick();
  }

  function finish(run: Run): void {
    run.message.time.completed = now();
    emit("message.updated", { info: run.message });
    emit("session.status", { sessionID: run.sessionId, status: { type: "idle" } });
    emit("session.idle", { sessionID: run.sessionId });
    runs.delete(run.sessionId);
  }

  /**
   * Ends a run without a reply. The message keeps its parts and is marked with
   * `error`, and whoever is listening hears the run end: the question it may
   * have been waiting on, the message, and the session going idle. A client
   * that only reconnected would otherwise wait for an idle that never comes.
   */
  function cancelRun(run: Run, errorName: string): void {
    if (run.cancelled) return;
    run.cancelled = true;
    for (const handle of run.timers.splice(0)) scheduler.clearTimeout(handle);
    run.message.error = { name: errorName, data: "The run was aborted" };
    run.message.time.completed = now();
    runs.delete(run.sessionId);
    for (const [id, pending] of pendingPermissions) {
      if (pending.run !== run) continue;
      pendingPermissions.delete(id);
      emit("permission.updated", answeredEvent(pending, "rejected", now()));
    }
    emit("message.updated", { info: run.message });
    emit("session.status", { sessionID: run.sessionId, status: { type: "idle" } });
    emit("session.idle", { sessionID: run.sessionId });
  }

  function startRun(sessionId: string, text: string): Run {
    const messages = transcript(sessionId);
    const created = now();
    messages.push({
      id: randomId("msg"),
      sessionID: sessionId,
      role: "user",
      time: { created, completed: created },
      parts: [{ id: randomId("msg"), type: "text", text }],
    });
    const message: MockAssistantMessage = {
      id: randomId("msg"),
      sessionID: sessionId,
      role: "assistant",
      time: { created, completed: null },
      modelID: "mock-model",
      providerID: "innoscale",
      mode: "build",
      agent: "build",
      path: { cwd: DIRECTORY, root: DIRECTORY },
      summary: false,
      error: null,
      parts: [],
    };
    messages.push(message);

    const run: Run = {
      sessionId,
      message,
      timers: [],
      cancelled: false,
      after(ms, callback) {
        run.timers.push(
          scheduler.setTimeout(() => {
            if (!run.cancelled) callback();
          }, ms),
        );
      },
      grant(part) {
        part.state = { ...part.state, status: "running", time: { start: now(), end: null } };
        emit("message.part.updated", { part });
        run.after(STEP.toolRunning, () => {
          const end = now();
          part.state = { ...part.state, status: "completed", output: TOOL.output, time: { start: end - STEP.toolRunning, end } };
          emit("message.part.updated", { part });
          run.after(STEP.toolToAnswer, () => streamAnswer(run, ANSWER));
        });
      },
      deny(part) {
        part.state = { ...part.state, status: "error", error: "Permission rejected", time: { start: now(), end: now() } };
        emit("message.part.updated", { part });
        run.after(STEP.toolToAnswer, () => streamAnswer(run, REJECTED_ANSWER));
      },
    };
    runs.set(sessionId, run);

    const askPermission = (part: MockToolPart) => {
      if (alwaysAllowed.get(sessionId)?.has(TOOL.name)) {
        run.grant(part);
        return;
      }
      const pending: PendingPermission = { id: randomId("per"), sessionId, run, part, createdAt: now() };
      pendingPermissions.set(pending.id, pending);
      emit("permission.asked", askedEvent(pending));
    };

    const toolPending = () => {
      const part: MockToolPart = {
        id: `prt_${++partCounter}`,
        sessionID: sessionId,
        messageID: message.id,
        type: "tool",
        callID: randomId("call"),
        tool: TOOL.name,
        state: {
          status: "pending",
          input: { command: TOOL.command, description: TOOL.description },
          title: TOOL.command,
          time: { start: null, end: null },
          metadata: {},
        },
      };
      message.parts.push(part);
      emit("message.part.updated", { part });
      run.after(STEP.toolToAsk, () => askPermission(part));
    };

    const reason = () => {
      const part: MockReasoningPart = {
        id: `prt_${++partCounter}`,
        sessionID: sessionId,
        messageID: message.id,
        type: "reasoning",
        text: "",
        time: { start: now(), end: null },
      };
      message.parts.push(part);
      let shown = 0;
      const tick = () => {
        shown = Math.min(REASONING.length, shown + STEP.reasonChunkLength);
        part.text = REASONING.slice(0, shown);
        emit("message.part.updated", { part });
        if (shown < REASONING.length) run.after(STEP.reasonChunk, tick);
        else {
          part.time.end = now();
          emit("message.part.updated", { part });
          run.after(STEP.reasonToTool, toolPending);
        }
      };
      tick();
    };

    emit("session.status", { sessionID: sessionId, status: { type: "busy" } });
    emit("message.updated", { info: message });
    run.after(STEP.reasonStart, reason);
    return run;
  }

  function handle(request: MockRequest): MockResponse {
    const path = request.path.replace(/\/+$/, "") || "/";
    const method = request.method;

    if (method === "GET" && /^\/api\/opencode\/(?:global\/event|event)$/.test(path)) {
      const denied = guard(null);
      if (denied) return denied;
      const queue = createFrameQueue();
      subscribers.add(queue);
      queue.push(sseEvent("server.connected", {}));
      // A page that reloaded, or remounted, mid-run must not wait for events it has missed.
      for (const sessionId of runs.keys()) {
        queue.push(sseEvent("session.status", { sessionID: sessionId, status: { type: "busy" } }));
      }
      for (const pending of pendingPermissions.values()) queue.push(sseEvent("permission.asked", askedEvent(pending)));
      return {
        status: 200,
        headers: SSE_HEADERS,
        stream: {
          next: () => queue.next(),
          cancel: () => {
            subscribers.delete(queue);
            queue.close();
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        },
      };
    }

    if (method === "GET" && /^\/api\/opencode\/(?:global\/health|health)$/.test(path)) {
      const denied = guard(null);
      if (denied) return denied;
      return json(200, { healthy: true, version: MOCK_RUNTIME_PIN });
    }

    const sessionMatch = /^\/api\/opencode\/session\/([^/]+)(?:\/(message|prompt|abort))?$/.exec(path);
    if (sessionMatch) {
      const sessionId = decodeLenient(sessionMatch[1]);
      const action = sessionMatch[2];
      const denied = guard(sessionId);
      if (denied) return denied;
      if (method === "GET" && !action) return json(200, sessionInfo(sessionId));
      if (method === "GET" && action === "message") return json(200, transcript(sessionId));
      if (method === "POST" && action === "prompt") {
        if (runs.has(sessionId)) return json(409, { error: "The session is busy", code: "session_busy" });
        const text = firstText(request.body);
        if (!text) return json(400, { error: "parts must include a text part", code: "invalid_prompt" });
        const run = startRun(sessionId, text);
        return json(200, { info: run.message, parts: run.message.parts });
      }
      if (method === "POST" && action === "abort") {
        const run = runs.get(sessionId);
        if (!run) return json(404, { error: "The session is not busy", code: "session_not_busy" });
        cancelRun(run, "MessageAbortedError");
        return json(200, {});
      }
    }

    const permissionMatch = /^\/api\/opencode\/permission\/([^/]+)\/reply$/.exec(path);
    if (method === "POST" && permissionMatch) {
      const id = decodeLenient(permissionMatch[1]);
      const pending = pendingPermissions.get(id);
      const denied = guard(pending?.sessionId ?? null);
      if (denied) return denied;
      if (!pending) return json(404, { error: "Permission not found", code: "permission_not_found" });
      const response = (request.body as { response?: unknown } | null)?.response;
      if (response !== "once" && response !== "always" && response !== "reject") {
        return json(400, { error: "response must be once, always or reject", code: "invalid_permission_response" });
      }
      pendingPermissions.delete(id);
      emit("permission.updated", answeredEvent(pending, response, now()));
      if (response === "reject") pending.run.deny(pending.part);
      else {
        if (response === "always") {
          const allowed = alwaysAllowed.get(pending.sessionId) ?? new Set<string>();
          allowed.add(TOOL.name);
          alwaysAllowed.set(pending.sessionId, allowed);
        }
        pending.run.grant(pending.part);
      }
      return json(200, {});
    }

    return json(404, { error: `Mock Gateway has no handler for ${method} ${request.path}`, code: "not_found" });
  }

  /** The sandbox goes away (recycled, suspended, destroyed): runs end and every event stream closes. */
  function stopAll(): void {
    for (const run of [...runs.values()]) cancelRun(run, "MessageAbortedError");
    for (const queue of subscribers) queue.close();
    subscribers.clear();
  }

  return { handle, stopAll };
}

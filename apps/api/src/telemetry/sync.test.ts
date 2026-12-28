import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSession } from "../runtime-sessions";
import { startFakeOpenCode, type FakeOpenCode } from "../testing/fake-opencode";
import { createClsClient } from "./cls-client";
import { MemoryTelemetryCursorStore } from "./cursor-store";
import { createLocalTelemetryLog } from "./local-log";
import { syncSessionTelemetry } from "./sync";
import type { TelemetryEvent } from "./types";

function makeBinding(overrides: Partial<RuntimeSession> = {}): RuntimeSession {
  return {
    id: "bind_1",
    controlPlane: "prod",
    productSessionId: "prod_ses_1",
    workspaceId: "ws_1",
    ownerUserId: "user_1",
    runtime: "opencode",
    directory: "/research/users/user_1/ws_1",
    sandboxId: "sbx_1",
    opencodeSessionIds: ["ses_oc_1"],
    runtimePin: "2.1.4",
    l2CheckpointKey: null,
    state: "ready",
    ...overrides,
  };
}

interface MockClsServer {
  url: string;
  requests: Array<{
    query: string;
    contentType: string | undefined;
    authorization: string | undefined;
    body: Buffer;
  }>;
  setStatus(status: number): void;
  close(): Promise<void>;
}

async function startMockClsServer(initialStatus = 200): Promise<MockClsServer> {
  let status = initialStatus;
  const requests: MockClsServer["requests"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://cls");
      requests.push({
        query: url.search,
        contentType: req.headers["content-type"],
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks),
      });
      res.writeHead(status, { "x-cls-requestid": "req-test-1" });
      res.end(status >= 400 ? "cls error" : "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setStatus(next) {
      status = next;
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

describe("syncSessionTelemetry", () => {
  const dirs: string[] = [];
  const servers: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("extracts messages from FakeOpenCode across mid-turn and final sync, writes local JSONL, and uploads CLS protobuf", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "innoscale-sync-"));
    dirs.push(dir);

    const fake: FakeOpenCode = await startFakeOpenCode({
      password: "pw",
      sessions: [{ id: "ses_oc_1", directory: "/research/users/user_1/ws_1" }],
      sessionMessages: {
        ses_oc_1: [
          {
            id: "u_turn_1",
            type: "user",
            text: "run analysis",
            time: { created: 1000 },
          },
          {
            id: "a1",
            type: "assistant",
            agent: "build",
            model: { providerID: "innoscale", id: "deepseek-v4.1-flash" },
            time: { created: 1030 },
            content: [
              {
                type: "tool",
                id: "c1",
                name: "bash",
                executed: true,
                time: { created: 1100, ran: 1120 },
                state: {
                  status: "running",
                  input: { command: "echo hi" },
                  metadata: {},
                },
              },
            ],
          },
        ],
      },
    });
    servers.push(fake);

    const cls = await startMockClsServer(200);
    servers.push(cls);

    const clsUrl = new URL(cls.url);
    const clsUploader = createClsClient({
      target: {
        scheme: "http",
        host: clsUrl.host,
        baseUrl: cls.url,
        topicId: "topic-daily-1",
        secretId: "sid",
        secretKey: "skey",
      },
    });

    const cursorStore = new MemoryTelemetryCursorStore();
    const fixedDate = new Date("2026-12-10T08:00:00.000Z");
    const localLog = createLocalTelemetryLog({ logDir: dir, now: () => fixedDate });
    const warn = vi.fn();

    // First sync mid-turn (e.g. pause / checkpoint)
    await syncSessionTelemetry({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: fake.url, runtimePin: "2.1.4" },
      env: "daily",
      sessions: { findByProductSessionId: async () => makeBinding() },
      cursorStore,
      localLog,
      clsUploader,
      password: "pw",
      log: { warn },
      now: () => fixedDate,
      pageLimit: 1, // exercise pagination against fake-opencode too
    });

    expect(warn).not.toHaveBeenCalled();
    expect(cls.requests).toHaveLength(1);
    expect(cls.requests[0]!.query).toBe("?topic_id=topic-daily-1");
    expect(cls.requests[0]!.contentType).toBe("application/x-protobuf");
    expect(cls.requests[0]!.authorization).toMatch(/^q-sign-algorithm=sha1&/);

    const cursorAfter1 = await cursorStore.get("prod_ses_1", "ses_oc_1");
    expect(cursorAfter1?.lastSeq).toBe(4);

    // Tool finishes, step ends, and idle closes the turn before onBeforeRelease
    fake.upsertSessionMessage("ses_oc_1", {
      id: "a1",
      type: "assistant",
      agent: "build",
      model: { providerID: "innoscale", id: "deepseek-v4.1-flash" },
      time: { created: 1030, completed: 1600 },
      finish: "stop",
      cost: 0.001,
      tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [
        {
          type: "tool",
          id: "c1",
          name: "bash",
          executed: true,
          time: { created: 1100, ran: 1120, completed: 1520 },
          state: {
            status: "completed",
            input: { command: "echo hi" },
            content: [{ type: "text", text: "hi\n" }],
          },
        },
      ],
    });
    fake.upsertSessionMessage("ses_oc_1", {
      id: "idle_1",
      type: "idle",
      outcome: "succeeded",
      time: { created: 1620 },
    });

    await syncSessionTelemetry({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: fake.url, runtimePin: "2.1.4" },
      env: "daily",
      sessions: { findByProductSessionId: async () => makeBinding() },
      cursorStore,
      localLog,
      clsUploader,
      password: "pw",
      log: { warn },
      now: () => fixedDate,
      pageLimit: 1,
    });

    expect(warn).not.toHaveBeenCalled();
    expect(cls.requests).toHaveLength(2);
    const cursorAfter2 = await cursorStore.get("prod_ses_1", "ses_oc_1");
    expect(cursorAfter2?.lastSeq).toBe(7);

    const lines = (await readFile(path.join(dir, "events-2026-12-10.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as TelemetryEvent);
    expect(lines.map((e) => [e.opencodeSeq, e.eventType, e.turnId])).toEqual([
      [1, "agent.prompt.submitted", "u_turn_1"],
      [2, "agent.execution.started", "u_turn_1"],
      [3, "agent.step.started", "u_turn_1"],
      [4, "agent.tool.called", "u_turn_1"],
      [5, "agent.tool.completed", "u_turn_1"],
      [6, "agent.step.completed", "u_turn_1"],
      [7, "agent.execution.completed", "u_turn_1"],
    ]);
    expect(lines[4]!.fields.tool_name).toBe("bash");
    expect(lines[4]!.fields.duration_ms).toBe("400");
    expect(lines[6]!.fields.duration_ms).toBe("620");
  });

  it("logs a warning and does not throw or advance cursor when CLS fails (no retry queue)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "innoscale-cls-fail-"));
    dirs.push(dir);

    const fake = await startFakeOpenCode({
      password: "pw",
      sessions: [{ id: "ses_oc_1", directory: "/research/users/user_1/ws_1" }],
      sessionMessages: {
        ses_oc_1: [{ id: "u1", type: "user", text: "hello", time: { created: 1000 } }],
      },
    });
    servers.push(fake);

    const cls = await startMockClsServer(503);
    servers.push(cls);

    const clsUrl = new URL(cls.url);
    const clsUploader = createClsClient({
      target: {
        scheme: "http",
        host: clsUrl.host,
        baseUrl: cls.url,
        topicId: "topic-daily-1",
        secretId: "sid",
        secretKey: "skey",
      },
    });

    const cursorStore = new MemoryTelemetryCursorStore();
    const fixedDate = new Date("2026-12-10T08:00:00.000Z");
    const localLog = createLocalTelemetryLog({ logDir: dir, now: () => fixedDate });
    const warn = vi.fn();

    await expect(
      syncSessionTelemetry({
        record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: fake.url },
        env: "daily",
        sessions: { findByProductSessionId: async () => makeBinding() },
        cursorStore,
        localLog,
        clsUploader,
        password: "pw",
        log: { warn },
        now: () => fixedDate,
      }),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      "CLS upload failed; skipping cursor advance",
      expect.objectContaining({ productSessionId: "prod_ses_1", eventCount: 1 }),
    );
    expect(await cursorStore.get("prod_ses_1", "ses_oc_1")).toBeNull();

    const localContent = await readFile(path.join(dir, "events-2026-12-10.jsonl"), "utf8");
    expect(localContent).toContain("agent.prompt.submitted");

    // If CLS comes back on a later hook before release, cursor advances cleanly
    cls.setStatus(200);
    await syncSessionTelemetry({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: fake.url },
      env: "daily",
      sessions: { findByProductSessionId: async () => makeBinding() },
      cursorStore,
      clsUploader,
      password: "pw",
      log: { warn },
      now: () => fixedDate,
    });
    expect((await cursorStore.get("prod_ses_1", "ses_oc_1"))?.lastSeq).toBe(1);
  });

  it("skips cleanly when endpoint or binding is absent, or when session lock is held", async () => {
    const cursorStore = new MemoryTelemetryCursorStore();
    const fetchMock = vi.fn();

    await syncSessionTelemetry({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: null },
      env: "daily",
      sessions: { findByProductSessionId: async () => makeBinding() },
      cursorStore,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await syncSessionTelemetry({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      env: "daily",
      sessions: { findByProductSessionId: async () => null },
      cursorStore,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const warn = vi.fn();
    await cursorStore.withSessionLock("prod_ses_1", async () => {
      await syncSessionTelemetry({
        record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
        env: "daily",
        sessions: { findByProductSessionId: async () => makeBinding() },
        cursorStore,
        log: { warn },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "skipped telemetry sync because another instance holds the session lock",
      { productSessionId: "prod_ses_1" },
    );
  });

  describe("subagent sessions", () => {
    const idle = (id: string, created: number) => ({ id, type: "idle", outcome: "succeeded", time: { created } });
    const step = (id: string, created: number, content: unknown[] = []) => ({
      id, type: "assistant", finish: "stop", time: { created, completed: created + 1 },
      tokens: { input: 7, output: 1 }, content,
    });
    const spawn = (childId: string) => ({
      type: "tool", id: `call_${childId}`, name: "subagent",
      state: { status: "completed", input: {}, metadata: { sessionID: childId, status: "running" } },
    });
    const report = (childId: string, created: number) => ({
      id: `syn_${childId}_${created}`, type: "synthetic", time: { created }, metadata: { source: "subagent", childID: childId },
    });

    function harness(messages: Record<string, unknown[]>) {
      const batches: TelemetryEvent[][] = [];
      const reads: string[] = [];
      const failFor = new Set<string>();
      const cursorStore = new MemoryTelemetryCursorStore();
      const run = (closeOpenTurn?: string) =>
        syncSessionTelemetry({
          record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://oc" },
          env: "daily",
          sessions: { findByProductSessionId: async () => makeBinding() },
          cursorStore,
          closeOpenTurn,
          clsUploader: {
            uploadEvents: async (events) => {
              if (failFor.has(events[0].opencodeSessionId)) throw new Error("cls down");
              batches.push(events);
            },
          },
          fetchImpl: (async (url: string) => {
            const id = new URL(url).pathname.split("/")[3];
            reads.push(id);
            return Response.json({ data: messages[id] ?? [], cursor: {} });
          }) as unknown as typeof fetch,
        });
      const take = () => batches.splice(0).flat();
      return { run, take, reads, failFor, cursorStore };
    }

    it("exports nested subagents once, marked with their parent and without a user prompt", async () => {
      const h = harness({
        ses_oc_1: [{ id: "u1", type: "user", text: "go", time: { created: 1 } }, step("a1", 2, [spawn("child")]), idle("i1", 4)],
        child: [{ id: "cu", type: "user", text: "sub", time: { created: 2 } }, step("ca", 3, [spawn("grand")]), idle("ci", 4)],
        grand: [{ id: "gu", type: "user", text: "sub2", time: { created: 3 } }, step("ga", 3), idle("gi", 4)],
      });
      await h.run();
      const events = h.take();
      expect(events.filter((e) => e.eventType === "agent.prompt.submitted").map((e) => e.opencodeSessionId)).toEqual(["ses_oc_1"]);
      const steps = events.filter((e) => e.eventType === "agent.step.completed");
      expect(steps.map((e) => [e.opencodeSessionId, e.fields.agent_scope, e.fields.parent_opencode_session_id, e.fields.tokens_input])).toEqual([
        ["ses_oc_1", "main", undefined, "7"],
        ["child", "subagent", "ses_oc_1", "7"],
        ["grand", "subagent", "child", "7"],
      ]);

      h.reads.length = 0;
      await h.run();
      expect(h.take()).toEqual([]);
      expect(h.reads).toEqual(["ses_oc_1"]);
    });

    it("comes back to a subagent that was still running, failed to upload, or worked again", async () => {
      const messages: Record<string, unknown[]> = {
        ses_oc_1: [{ id: "u1", type: "user", text: "go", time: { created: 1 } }, step("a1", 2, [spawn("child")]), idle("i1", 4)],
        child: [{ id: "cu", type: "user", time: { created: 2 } }, step("ca", 3)],
      };
      const h = harness(messages);
      await h.run();
      h.take();
      expect((await h.cursorStore.get("prod_ses_1", "ses_oc_1"))?.state.pendingChildSessionIds).toEqual(["child"]);

      messages.child.push(idle("ci", 9));
      h.failFor.add("child");
      await h.run();
      expect(h.take()).toEqual([]);
      h.failFor.clear();
      await h.run();
      expect(h.take().map((e) => e.eventType)).toEqual(["agent.execution.completed"]);
      expect((await h.cursorStore.get("prod_ses_1", "ses_oc_1"))?.state.pendingChildSessionIds).toBeUndefined();

      messages.ses_oc_1.push(report("child", 20), step("a2", 21), idle("i2", 23));
      messages.child.push(step("cb", 18), idle("cj", 19));
      await h.run();
      expect(h.take().filter((e) => e.opencodeSessionId === "child" && e.eventType === "agent.step.completed").map((e) => e.opencodeEventId)).toEqual(["cb"]);
    });

    it("closes the running turns of the session and its subagents on release", async () => {
      const h = harness({
        ses_oc_1: [{ id: "u1", type: "user", text: "go", time: { created: 1 } }, step("a1", 2, [spawn("child")])],
        child: [{ id: "cu", type: "user", time: { created: 2 } }, step("ca", 3)],
      });
      await h.run("sandbox_released:user");
      const ends = h.take().filter((e) => e.eventType === "agent.execution.completed");
      expect(ends.map((e) => [e.opencodeSessionId, e.fields.status, e.fields.interrupt_reason])).toEqual([
        ["ses_oc_1", "interrupted", "sandbox_released:user"],
        ["child", "interrupted", "sandbox_released:user"],
      ]);
    });
  });
});

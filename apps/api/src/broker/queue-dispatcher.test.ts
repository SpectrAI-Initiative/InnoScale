import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as ledger from "@/lib/billing/ledger";
import { createSessionLauncher } from "../binding/session-launcher";
import { createGatewayTurnRunner } from "../gateway/turn-runner";
import { SandboxBroker } from "./broker";
import { readBrokerConfig } from "./config";
import { SandboxCapacityError, SandboxQuotaExceededError } from "./errors";
import { SandboxQueueDispatcher } from "./queue-dispatcher";
import { MemorySandboxQueueStore } from "./queue-store";
import { FakeSandboxProvider } from "./providers/fake";
import { MemorySandboxStore } from "./store";
import { startFakeOpenCode, type FakeOpenCode } from "../testing/fake-opencode";
import { createMemoryDeps } from "../testing/memory-deps";

describe("SandboxQueueDispatcher", () => {
  let fake: FakeOpenCode;
  const originalAuthMode = process.env.AUTH_MODE;

  beforeAll(async () => {
    fake = await startFakeOpenCode({ password: "pw" });
  });

  afterAll(async () => {
    await fake.close();
  });

  beforeEach(() => {
    process.env.AUTH_MODE = "local";
    fake.reset({ sessions: [], nextIds: ["oc_1", "oc_2", "oc_3", "oc_4", "oc_5", "oc_6"] });
    fake.requests.length = 0;
  });

  afterAll(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  function setupHarness(options: {
    plane?: string;
    promptAckTimeoutMs?: number;
    maxPerUser?: string;
    maxInstances?: string;
    existingSessions?: string[];
    onQueueChange?: (userId: string | null, reason: string) => void;
    checkEligibility?: SandboxQueueDispatcher["deps"]["checkEligibility"];
  } = {}) {
    let clock = Date.parse("2026-12-25T00:00:00.000Z");
    const sandboxStore = new MemorySandboxStore(options.plane ?? "test");
    const queueStore = new MemorySandboxQueueStore("test");
    const provider = new FakeSandboxProvider("docker", true);
    const config = readBrokerConfig({
      SANDBOX_MODE: "remote",
      SANDBOX_PROVIDER: "docker",
      SANDBOX_DOCKER_ALLOWED: "true",
      SANDBOX_RUNTIME_IMAGE: "innoscale-opencode-runtime:test",
      SANDBOX_MAX_PER_USER: options.maxPerUser ?? "2",
      SANDBOX_MAX_INSTANCES: options.maxInstances ?? "10",
      SANDBOX_CREATE_TIMEOUT_SEC: "30",
    });

    const memory = createMemoryDeps({
      users: [],
      workspaces: [],
      productSessions: options.existingSessions ?? [
        "alice/ws-a/a1",
        "alice/ws-a/a2",
        "alice/ws-a/a3",
        "alice/ws-a/a4",
        "bob/ws-b/b1",
        "bob/ws-b/b2",
        "bob/ws-b/b3",
        "charlie/ws-c/c1",
      ],
      runtime: { baseUrl: fake.url, password: "pw", sandboxId: "sbx", pin: "2.4.3", forceDeny: [] },
    });

    const sessionNames = new Map<string, string>([
      ["a3", "新对话2"],
      ["b3", "新对话1"],
    ]);

    const broker = new SandboxBroker({
      config,
      store: sandboxStore,
      provider,
      now: () => new Date(clock),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const runtimeFor = async () => memory.deps.runtime;
    const sessionLauncher = createSessionLauncher({
      runtime: memory.deps.runtime,
      runtimeFor,
      runtimeSessions: memory.runtimeSessions,
    });
    const turnRunner = createGatewayTurnRunner({
      runtime: memory.deps.runtime,
      runtimeFor,
      onTurnStart: async ({ productSessionId }) => {
        await broker.markBusy(productSessionId);
      },
      onTurnEnd: async ({ productSessionId }) => {
        await broker.markIdle(productSessionId);
      },
      settlePollMs: 5,
      promptAckTimeoutMs: options.promptAckTimeoutMs,
    });

    const dispatcher = new SandboxQueueDispatcher({
      broker,
      sandboxStore,
      queueStore,
      runtimeSessions: memory.runtimeSessions,
      sessionLauncher,
      turnRunner,
      runtimePin: "2.4.3",
      sandboxDirectory: "/research/users/alice/ws",
      createTimeoutSec: config.createTimeoutSec,
      now: () => new Date(clock),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      onQueueChange: options.onQueueChange,
      checkEligibility: options.checkEligibility,
      productSessionExists: memory.deps.productSessionExists,
      getSessionName: async ({ productSessionId }) => sessionNames.get(productSessionId) ?? null,
      renameSession: async ({ productSessionId, name }) => {
        sessionNames.set(productSessionId, name);
      },
    });
    broker.setQueueHooks({
      onSlotAvailable: () => dispatcher.kick(),
      checkQueueAhead: (ctx) => dispatcher.checkQueueAhead(ctx),
    });

    return {
      broker,
      sandboxStore,
      queueStore,
      dispatcher,
      memory,
      sessionNames,
      provider,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("cancels C during allocation after A releases a slot without dispatching or charging", async () => {
    const h = setupHarness();
    const input = { userId: "alice", workspaceId: "ws-a", workspacePath: "/w/a" };
    for (const sessionId of ["a1", "a2"]) {
      await h.broker.ensure({ ...input, sessionId });
      await h.broker.markBusy(sessionId);
    }
    const { record } = await h.queueStore.enqueue({ ...input, ownerUserId: "alice", sessionId: "a3",
      directory: "/w/a", prompt: "只回复 C26", reason: "user_quota" });
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect(await h.queueStore.findActiveBySession("a3")).toMatchObject({ status: "queued" });
    const boot = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const ensure = h.broker.ensure.bind(h.broker);
    vi.spyOn(h.broker, "ensure").mockImplementationOnce(async (args) => {
      const result = await ensure(args);
      ready.resolve();
      await boot.promise;
      return result;
    });
    const busy = vi.spyOn(h.broker, "markBusy");
    await h.broker.markIdle("a1");
    h.dispatcher.kick();
    await ready.promise;
    const cancellation = await h.queueStore.cancel("alice", "a3").catch((error) => error.code);
    boot.resolve();
    await h.dispatcher.waitForIdle();
    expect.soft(cancellation).toMatchObject({ id: record.id, status: "cancelled", prompt: "只回复 C26" });
    expect.soft(busy).not.toHaveBeenCalledWith("a3");
    expect(fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
    expect((await h.sandboxStore.findLiveBySession("a3"))?.status).toBe("paused");
  });

  it.each(["idle", "busy", "requeued"])("handles a cancel at the gateway submission boundary (%s)", async (state) => {
    const h = setupHarness();
    const input = { userId: "alice", ownerUserId: "alice", workspaceId: "ws-a", sessionId: "a3",
      directory: "/w/a", prompt: "C26", reason: "user_quota" as const };
    const { record } = await h.queueStore.enqueue(input);
    const submit = h.queueStore.beginSubmission.bind(h.queueStore);
    vi.spyOn(h.queueStore, "beginSubmission").mockImplementationOnce(async (...args) => {
      await h.queueStore.cancel("alice", "a3", undefined, record.id);
      if (state === "busy") await h.broker.markBusy("a3");
      if (state === "requeued") await h.queueStore.enqueue({ ...input, prompt: "replacement" });
      return submit(...args);
    });
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect(h.queueStore.rows.get(record.id)?.status).toBe("cancelled");
    expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(0);
    const expected = state === "busy" ? "busy" : state === "idle" ? "paused" : "bound";
    expect((await h.sandboxStore.findLiveBySession("a3"))?.status).toBe(expected);
    if (state === "requeued") {
      expect(await h.queueStore.findActiveBySession("a3")).toMatchObject({ prompt: "replacement" });
    }
  });

  it("leaves a queued job waiting when another environment holds the last slot", async () => {
    const h = setupHarness({ plane: "pre3", maxPerUser: "1" });
    const input = { userId: "alice", workspaceId: "ws-a", sessionId: "a1" };
    await h.broker.ensure({ ...input, workspacePath: "/w/a" });
    const row = await h.sandboxStore.findLiveBySession("a1");
    h.sandboxStore.records.set(row!.id, { ...row!, controlPlane: "prod" });
    await h.queueStore.enqueue({ ...input, sessionId: "a2", ownerUserId: "alice",
      directory: "/w/a", prompt: "queued", reason: "user_quota" });
    const ensure = vi.spyOn(h.broker, "ensure");
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect(ensure).not.toHaveBeenCalled();
    expect(await h.queueStore.findActiveBySession("a2")).toMatchObject({ status: "queued" });
  });

  it("enforces Anti-HOL Blocking: personally full user A at head does not block user B with free quota", async () => {
    const h = setupHarness({ maxPerUser: "2", maxInstances: "10" });
    await h.broker.ensure({ userId: "alice", workspaceId: "ws-a", sessionId: "a1", workspacePath: "/w/a" });
    await h.broker.ensure({ userId: "alice", workspaceId: "ws-a", sessionId: "a2", workspacePath: "/w/a" });
    await h.broker.markBusy("a1");
    await h.broker.markBusy("a2");

    await h.broker.ensure({ userId: "bob", workspaceId: "ws-b", sessionId: "b1", workspacePath: "/w/b" });
    await h.broker.ensure({ userId: "bob", workspaceId: "ws-b", sessionId: "b2", workspacePath: "/w/b" });
    await h.broker.markBusy("b1");
    await h.broker.markBusy("b2");

    // Alice queues a3 first (seq 1), then Bob queues b3 (seq 2).
    await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a3",
      directory: "/w/a",
      prompt: "Alice queued prompt",
      reason: "user_quota",
    });
    await h.queueStore.enqueue({
      userId: "bob",
      ownerUserId: "bob",
      workspaceId: "ws-b",
      sessionId: "b3",
      directory: "/w/b",
      prompt: "Bob queued prompt",
      reason: "user_quota",
    });

    // While Alice is still 2/2 busy, Bob finishes b1 -> b3 must run without being blocked by a3!
    await h.broker.markIdle("b1");
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();

    expect(await h.queueStore.findActiveBySession("a3")).toMatchObject({ status: "queued" });
    expect(await h.queueStore.findActiveBySession("b3")).toBeNull();
    const bobQueue = [...h.queueStore.rows.values()].find((r) => r.sessionId === "b3");
    expect(bobQueue).toMatchObject({ status: "done" });
    expect(h.sessionNames.get("b3")).toBe("Bob queued pro…");
    const promptReqs = fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt"));
    expect(promptReqs).toHaveLength(1);
    expect(JSON.parse(promptReqs[0].body.toString("utf8"))).toEqual({ id: bobQueue!.id.replace(/^sbq_/, "msg_"), text: "Bob queued prompt" });
  });

  it("prevents line-jumping on both user quota and platform capacity and delivers offline prompt + auto-title", async () => {
    const h = setupHarness({ maxPerUser: "2", maxInstances: "3" });
    await h.broker.ensure({ userId: "alice", workspaceId: "ws-a", sessionId: "a1", workspacePath: "/w/a" });
    await h.broker.markBusy("a1");
    await h.broker.ensure({ userId: "alice", workspaceId: "ws-a", sessionId: "a2", workspacePath: "/w/a" });
    await h.broker.markBusy("a2");
    await h.broker.ensure({ userId: "bob", workspaceId: "ws-b", sessionId: "b1", workspacePath: "/w/b" });
    await h.broker.markBusy("b1");

    // Alice queues a3 (seq 1). Platform is also full (3/3), Bob queues b2 (seq 2).
    await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a3",
      directory: "/w/a",
      prompt: "帮我分析蛋白折叠路径",
      reason: "user_quota",
    });
    await h.queueStore.enqueue({
      userId: "bob",
      ownerUserId: "bob",
      workspaceId: "ws-b",
      sessionId: "b2",
      directory: "/w/b",
      prompt: "Bob question",
      reason: "platform_capacity",
    });

    // Alice finishes a1 and releases it: platform drops to 2/3, Alice active=1/2.
    await h.broker.release({ sessionId: "a1", userId: "alice", reason: "user", force: true });

    // Even before dispatcher runs, Alice cannot cut ahead of a3 with a4,
    // and Charlie cannot cut ahead of b2 (eligible platform waiter) for the freed platform slot!
    await expect(
      h.broker.ensure({ userId: "alice", workspaceId: "ws-a", sessionId: "a4", workspacePath: "/w/a" }),
    ).rejects.toBeInstanceOf(SandboxQuotaExceededError);
    await expect(
      h.broker.ensure({ userId: "charlie", workspaceId: "ws-c", sessionId: "c1", workspacePath: "/w/c" }),
    ).rejects.toBeInstanceOf(SandboxCapacityError);

    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();

    expect([...h.queueStore.rows.values()].find((r) => r.sessionId === "a3")).toMatchObject({ status: "done" });
    expect([...h.queueStore.rows.values()].find((r) => r.sessionId === "b2")).toMatchObject({ status: "done" });
    expect(h.sessionNames.get("a3")).toBe("分析蛋白折叠路径");
    // Both ran in strict FIFO order (a3 first, then once a3 finished and became idle, b2 yielded a3 and ran).
    const dispatchedTexts = fake.requests
      .filter((r) => r.method === "POST" && r.path.endsWith("/prompt"))
      .map((r) => JSON.parse(r.body.toString("utf8")).text);
    expect(dispatchedTexts).toEqual(["帮我分析蛋白折叠路径", "Bob question"]);
  });

  it("serializes dispatches per user so A3 completes before A4 claims a slot", async () => {
    const h = setupHarness({ maxPerUser: "2", maxInstances: "10" });
    await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a3",
      directory: "/w/a",
      prompt: "First",
      reason: "user_quota",
    });
    await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a4",
      directory: "/w/a",
      prompt: "Second",
      reason: "user_quota",
    });

    await h.dispatcher.tick();
    // Wait one microtask: only a3 is claimed/started in this first pass, while a4 waits for a3 to finish dispatching,
    // or executes right after a3 kicks on completion.
    const rowA4 = () => [...h.queueStore.rows.values()].find((r) => r.sessionId === "a4")!;
    expect(rowA4().attempts).toBeLessThanOrEqual(1);
    await h.dispatcher.waitForIdle();

    const rows = [...h.queueStore.rows.values()].sort((a, b) => a.seq - b.seq);
    expect(rows.map((r) => r.status)).toEqual(["done", "done"]);
    const promptOrder = fake.requests
      .filter((r) => r.method === "POST" && r.path.endsWith("/prompt"))
      .map((r) => JSON.parse(r.body.toString("utf8")).text);
    expect(promptOrder).toEqual(["First", "Second"]);
  });

  it("marks item failed on billing refusal and cancels deleted sessions during dispatch", async () => {
    const h = setupHarness({
      existingSessions: ["alice/ws-a/a3"], // a4 missing from COS
      checkEligibility: async ({ productSessionId }) =>
        productSessionId === "a3"
          ? { status: 402, body: { error: "余额不足", code: "billing_rejected" } }
          : null,
    });

    await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a3",
      directory: "/w/a",
      prompt: "Should fail billing",
      reason: "user_quota",
    });
    await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a4",
      directory: "/w/a",
      prompt: "Deleted session",
      reason: "user_quota",
    });

    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();

    const rows = [...h.queueStore.rows.values()];
    expect(rows.find((r) => r.sessionId === "a3")).toMatchObject({ status: "failed", failureCode: "billing_rejected" });
    expect(rows.find((r) => r.sessionId === "a4")).toMatchObject({ status: "cancelled" });
    expect(fake.requests.filter((r) => r.path.endsWith("/prompt"))).toHaveLength(0);
  });

  const queuedC = {
    userId: "alice", ownerUserId: "alice", workspaceId: "ws-a", sessionId: "a3",
    directory: "/w/a", prompt: "C26", reason: "user_quota" as const,
    nowIso: "2026-12-25T00:00:00.000Z",
  };

  it.each(["reset", 502, 503, 504] as const)("does not replay C when its receipt is lost (%s)", async failure => {
    const h = setupHarness();
    const { record } = await h.queueStore.enqueue(queuedC);
    const delivered: string[] = [];
    const id = record.id.replace(/^sbq_/, "msg_");
    let created = 0;
    fake.intercept = (req, res) => {
      if (req.method === "POST" && req.path === "/api/session/oc_1/prompt") {
        delivered.push(JSON.parse(req.body.toString()).text);
        created = Date.now();
        fake.sessions[0].idle = created + 1;
        if (failure === "reset") res.destroy();
        else res.writeHead(failure).end();
        return true;
      }
      if (req.method === "GET" && req.path === `/api/session/oc_1/message/${id}`) {
        res.end(JSON.stringify({ data: { id, type: "user", text: delivered[0], time: { created: created - 60000 } } }));
        return true;
      }
      return false;
    };
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect.soft(delivered).toEqual(["C26"]);
    expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "done", attempts: 1 });
    await vi.waitFor(async () => expect((await h.sandboxStore.findLiveBySession("a3"))?.status).toBe("bound"));
  });

  it("does not claim another simultaneous identical prompt when C never arrived", async () => {
    const h = setupHarness();
    const { record } = await h.queueStore.enqueue(queuedC);
    const settle = vi.spyOn(ledger, "settleCompletedUsage").mockResolvedValue(undefined);
    fake.intercept = (req, res) => {
      if (req.path.endsWith("/prompt")) {
        fake.sessions[0].tokens = { input: 11, output: 22 };
        fake.sessions[0].idle = Date.now() + 2;
        res.destroy();
        return true;
      }
      if (req.path.includes("/message")) {
        const other = { type: "user", id: "msg_other", text: "C26", time: { created: Date.now() } };
        res.end(JSON.stringify({ data: req.path.endsWith("/message") ? [other] : other }));
        return true;
      }
      return false;
    };
    try {
      await h.dispatcher.tick();
      await h.dispatcher.waitForIdle();
      await vi.waitFor(async () => expect((await h.sandboxStore.findLiveBySession("a3"))?.status).toBe("bound"));
      expect.soft(await h.queueStore.getById(record.id)).toMatchObject({ status: "failed", failureCode: "submission_unknown" });
      expect(settle).not.toHaveBeenCalled();
    } finally {
      settle.mockRestore();
    }
  });

  it("recovers a queued turn when the runtime saves it but never sends headers", async () => {
    const h = setupHarness({ promptAckTimeoutMs: 150 });
    const { record } = await h.queueStore.enqueue(queuedC);
    let created = 0;
    let stalled = false;
    let release: (() => void) | undefined;
    fake.intercept = (req, res) => {
      if (req.path.endsWith("/prompt")) {
        created = Date.now();
        fake.sessions[0].idle = created + 1;
        release = () => res.destroy();
        return true;
      }
      const id = record.id.replace(/^sbq_/, "msg_");
      if (req.path.endsWith(`/message/${id}`)) {
        res.writeHead(404).end();
        return true;
      }
      if (req.path.endsWith("/inbox")) {
        res.end(JSON.stringify({ data: [{ type: "user", sessionID: "oc_1", id, payload: { text: "C26" } }] }));
        return true;
      }
      return false;
    };
    const watchdog = setTimeout(() => { stalled = true; release?.(); }, 2000);
    try {
      await h.dispatcher.tick();
      await h.dispatcher.waitForIdle();
      expect(stalled).toBe(false);
      expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(1);
      expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "done" });
      await vi.waitFor(async () => expect((await h.sandboxStore.findLiveBySession("a3"))?.status).toBe("bound"));
    } finally {
      clearTimeout(watchdog);
      release?.();
    }
  });

  it("settles exactly once when the accepted message becomes visible after a lost response", async () => {
    const h = setupHarness();
    const { record } = await h.queueStore.enqueue(queuedC);
    const settle = vi.spyOn(ledger, "settleCompletedUsage").mockResolvedValue(undefined);
    let reads = 0;
    let created = 0;
    fake.intercept = (req, res) => {
      if (req.path.endsWith("/prompt")) {
        created = Date.now();
        fake.sessions[0].tokens = { input: 20, output: 30 };
        fake.sessions[0].idle = created + 1;
        res.destroy();
        return true;
      }
      const id = record.id.replace(/^sbq_/, "msg_");
      if (req.path.endsWith(`/message/${id}`)) {
        if (++reads === 1) res.writeHead(404).end();
        else res.end(JSON.stringify({ data: { id, type: "user", text: "C26", time: { created } } }));
        return true;
      }
      return false;
    };
    try {
      await h.dispatcher.tick();
      await h.dispatcher.waitForIdle();
      await vi.waitFor(async () => expect((await h.sandboxStore.findLiveBySession("a3"))?.status).toBe("bound"));
      expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "done" });
      expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(1);
      expect(reads).toBe(2);
      expect(settle.mock.calls.map(([user, key, usage]) => [user, key, usage.tokens]))
        .toEqual([["alice", "gateway-turn:oc_1:50", 50]]);
    } finally {
      settle.mockRestore();
    }
  });

  it("rejects mismatched text and an inbox entry from a different session", async () => {
    const h = setupHarness();
    const { record } = await h.queueStore.enqueue(queuedC);
    const id = record.id.replace(/^sbq_/, "msg_");
    let reads = 0;
    fake.intercept = (req, res) => {
      if (req.path.endsWith("/prompt")) {
        res.destroy();
        return true;
      }
      if (req.path.endsWith(`/message/${id}`)) {
        if (++reads === 1) res.end(JSON.stringify({ data: { type: "user", id, text: "unrelated" } }));
        else res.writeHead(404).end();
        return true;
      }
      if (req.path.endsWith("/inbox")) {
        res.end(JSON.stringify({ data: [{ type: "user", id, sessionID: "oc_2", payload: { text: "C26" } }] }));
        return true;
      }
      return false;
    };
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect.soft(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(1);
    expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "failed", failureCode: "submission_unknown" });
    expect((await h.sandboxStore.findLiveBySession("a3"))?.status).toBe("bound");
  });

  it("recovers an unsent prompt on its own idle host even at full capacity", async () => {
    const h = setupHarness({ maxPerUser: "1", maxInstances: "1" });
    const { record } = await h.queueStore.enqueue(queuedC);
    await h.queueStore.claim(record.id, queuedC.nowIso);
    await h.broker.ensure({ ...queuedC, workspacePath: "/w/a", fromQueue: true });
    // The first dispatcher died after allocating the last slot, before submission.
    h.advance(65_000);
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(1);
    expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "done", attempts: 2 });
  });

  it("waits for an existing running turn before retrying a recovered prompt", async () => {
    const h = setupHarness();
    const { record } = await h.queueStore.enqueue(queuedC);
    await h.queueStore.claim(record.id, queuedC.nowIso);
    await h.broker.ensure({ ...queuedC, workspacePath: "/w/a", fromQueue: true });
    await h.broker.markBusy("a3");
    h.advance(65_000);
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "queued", attempts: 1 });
    expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(0);
    await h.broker.markIdle("a3");
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(1);
  });

  it("ignores a timed-out worker's error while its replacement is preparing", async () => {
    const blocked = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const onQueueChange = vi.fn();
    const h = setupHarness({ onQueueChange, checkEligibility: async () => {
      if (++calls === 1) {
        first.resolve();
        await blocked.promise;
        throw new Error("old request failed");
      }
      second.resolve();
      await release.promise;
      return null;
    } });
    const { record } = await h.queueStore.enqueue(queuedC);
    await h.dispatcher.tick();
    await first.promise;
    h.advance(65_000);
    await h.dispatcher.tick();
    await second.promise;
    blocked.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect.soft(await h.queueStore.findActiveBySession("a3")).toMatchObject({ attempts: 2 });
    expect.soft(onQueueChange).not.toHaveBeenCalledWith("alice", "queue_failed");
    release.resolve();
    await h.dispatcher.waitForIdle();
    expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "done", attempts: 2 });
    expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(1);
  });

  it.each(["submitting", "dispatching"] as const)("never retries an ambiguous %s after a restart", async status => {
    const h = setupHarness();
    const { record } = await h.queueStore.enqueue(queuedC);
    await h.queueStore.claim(record.id, queuedC.nowIso);
    // Old releases used "dispatching" both before and after sending the request.
    h.queueStore.rows.get(record.id)!.status = status;
    const result = () => h.queueStore.cancel("alice", "a3", undefined, record.id);
    await expect.soft(result()).rejects.toMatchObject({ code: "queue_submitting" });
    h.advance(65_000);
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();
    expect(await h.queueStore.getById(record.id)).toMatchObject({ status: "failed", attempts: 1 });
    expect(fake.requests.filter(r => r.path.endsWith("/prompt"))).toHaveLength(0);
  });

  it("recovers stale dispatching rows while preserving original seq", async () => {
    const h = setupHarness();
    const first = await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a3",
      directory: "/w/a",
      prompt: "Stale recover",
      reason: "user_quota",
    });
    await h.queueStore.claim(first.record.id, "2026-12-25T00:00:00.000Z");
    await h.queueStore.enqueue({
      userId: "alice",
      ownerUserId: "alice",
      workspaceId: "ws-a",
      sessionId: "a4",
      directory: "/w/a",
      prompt: "Later",
      reason: "user_quota",
    });

    // Advance clock past createTimeoutSec (30) + 30s = 60s.
    h.advance(65_000);
    await h.dispatcher.tick();
    await h.dispatcher.waitForIdle();

    const promptOrder = fake.requests
      .filter((r) => r.method === "POST" && r.path.endsWith("/prompt"))
      .map((r) => JSON.parse(r.body.toString("utf8")).text);
    // Original seq for a3 was preserved so Stale recover ran BEFORE Later!
    expect(promptOrder).toEqual(["Stale recover", "Later"]);
  });
});

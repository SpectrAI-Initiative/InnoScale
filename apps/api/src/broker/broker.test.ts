import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SandboxBroker, type BrokerDeps } from "./broker";
import { readBrokerConfig } from "./config";
import {
  SandboxCapacityError,
  SandboxCheckpointError,
  SandboxCircuitOpenError,
  SandboxConfigError,
  SandboxDisabledError,
  SandboxNotFoundError,
  SandboxOwnershipError,
  SandboxProviderError,
  SandboxQuotaExceededError,
} from "./errors";
import { createSandboxCredentials, verifyRelayToken } from "./credentials";
import { FakeSandboxProvider } from "./providers/fake";
import { MemorySandboxStore } from "./store";
import type { CheckpointHooks, EnsureInput } from "./types";

it("serializes the last account slot and cannot yield another plane's standby host", async () => {
  const prod = new MemorySandboxStore("prod");
  const pre = new MemorySandboxStore("pre3", prod.records);
  const a = setup({ SANDBOX_MAX_PER_USER: "1" }, { store: prod }).broker;
  const b = setup({ SANDBOX_MAX_PER_USER: "1" }, { store: pre }).broker;
  const results = await Promise.allSettled([a.ensure(req("u1", "a")), b.ensure(req("u1", "b"))]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const loser = results[0].status === "fulfilled" ? b : a;
  await expect(loser.ensure(req("u1", "retry"))).rejects.toBeInstanceOf(SandboxQuotaExceededError);
  expect(await prod.listByUser("u1", undefined, "account")).toHaveLength(1);
});

const BASE_ENV = {
  SANDBOX_MODE: "remote",
  SANDBOX_PROVIDER: "docker",
  SANDBOX_DOCKER_ALLOWED: "true",
  SANDBOX_RUNTIME_IMAGE: "innoscale-opencode-runtime:v2.4.2-test",
  SANDBOX_IDLE_TTL_SEC: "600",
  SANDBOX_BREAKER_MIN_SAMPLES: "4",
};

function setup(
  env: Record<string, string> = {},
  deps: Partial<BrokerDeps> = {},
  provider = new FakeSandboxProvider(),
) {
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  const store = new MemorySandboxStore();
  const config = readBrokerConfig({ ...BASE_ENV, ...env });
  const broker = new SandboxBroker({
    config,
    store,
    provider,
    now: () => new Date(clock),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...deps,
  });
  return {
    broker,
    store,
    provider,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function req(userId: string, sessionId: string, extra: Partial<EnsureInput> = {}): EnsureInput {
  return { userId, sessionId, workspaceId: `ws-${userId}`, workspacePath: `/research/${userId}/proj`, ...extra };
}

const eventTypes = (store: MemorySandboxStore) => store.events.map((e) => e.type);

describe("SandboxBroker.ensure", () => {
  it("creates a general 4C/8GiB/10GiB sandbox with the configured runtime pin", async () => {
    const { broker, provider, store } = setup();
    const result = await broker.ensure(req("u1", "s1"));

    expect(result).toMatchObject({ status: "bound", reused: false, runtimeStatus: "fresh", runtimePin: "v2.4.2-test" });
    expect(result.endpoint).toMatch(/^http:\/\//);
    expect(provider.created[0].tier).toMatchObject({ id: "general", cpu: 4, memoryMiB: 8192, diskGiB: 10 });
    expect(provider.created[0].workspacePath).toBe("/research/u1/proj");
    const record = await store.get(result.sandboxId);
    expect(record).toMatchObject({ userId: "u1", sessionId: "s1", cpu: 4, provider: "docker" });
    expect(eventTypes(store)).toEqual(["create_requested", "created"]);
  });

  it("reuses the same sandbox for the same session (F3)", async () => {
    const { broker, provider } = setup();
    const first = await broker.ensure(req("u1", "s1"));
    const second = await broker.ensure(req("u1", "s1"));

    expect(second.sandboxId).toBe(first.sandboxId);
    expect(second.reused).toBe(true);
    expect(provider.created).toHaveLength(1);
  });

  it("yields an idle sandbox so a third session can start (F4)", async () => {
    const { broker, store, advance } = setup();
    const first = await broker.ensure(req("u1", "s1"));
    advance(1_000);
    await broker.ensure(req("u1", "s2"));

    // Opening a third conversation must reclaim the least-recent idle slot,
    // not block on sandboxes that are only warm between turns.
    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false, status: "bound" });
    expect((await store.get(first.sandboxId))!).toMatchObject({ status: "paused", releaseReason: null });
    expect(eventTypes(store)).toContain("paused");
    expect(eventTypes(store)).not.toContain("quota_rejected");

    // The more recently used idle session and the new one keep working.
    await expect(broker.ensure(req("u1", "s2"))).resolves.toMatchObject({ reused: true });
    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: true });
  });

  it("yields an idle sandbox cleanly even when CreateSandboxSnapshot fails with auth error", async () => {
    const checkpoint = vi.fn(async () => {
      throw new SandboxProviderError(
        "CreateSandboxSnapshot failed: AuthFailure.UnauthorizedOperation: Unauthorized operation (cached)",
      );
    });
    const onBeforeRelease = vi.fn(async () => undefined);
    const { broker, store, advance } = setup({}, { checkpoints: { checkpoint }, onBeforeRelease });
    const first = await broker.ensure(req("u1", "s1"));
    advance(1_000);
    await broker.ensure(req("u1", "s2"));

    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false, status: "bound" });
    expect((await store.get(first.sandboxId))!).toMatchObject({ status: "paused", releaseReason: null });
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(onBeforeRelease).toHaveBeenCalledWith(expect.objectContaining({ id: first.sandboxId }), "quota_yield");
    expect(eventTypes(store)).toContain("checkpoint_failed");
  });

  it("deduplicates concurrent quota_yield reclaims on the same victim sandbox", async () => {
    const provider = new FakeSandboxProvider();
    let resolvePause!: () => void;
    const pauseStarted = new Promise<void>((res) => {
      const origPause = provider.pause!.bind(provider);
      provider.pause = vi.fn(async (ref) => {
        res();
        await new Promise<void>((done) => {
          resolvePause = done;
        });
        await origPause(ref);
      });
    });
    const onBeforeRelease = vi.fn(async () => undefined);
    const { broker, advance } = setup({}, { onBeforeRelease }, provider);
    const s1 = await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    advance(1_000);
    const s2 = await broker.ensure(req("u1", "s2"));

    // Two new sessions race into ensure while only s2 is bound (s1 is busy).
    const p3 = broker.ensure(req("u1", "s3"));
    const p4 = broker.ensure(req("u1", "s4"));
    await pauseStarted;
    resolvePause();

    const settled = await Promise.allSettled([p3, p4]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(SandboxQuotaExceededError);

    expect(provider.pause).toHaveBeenCalledTimes(1);
    expect(onBeforeRelease).toHaveBeenCalledTimes(1);
    expect(onBeforeRelease).toHaveBeenCalledWith(expect.objectContaining({ id: s2.sandboxId }), "quota_yield");
    expect((await broker.hostOf("s1"))?.id).toBe(s1.sandboxId);
  });

  it("ignores victim SandboxNotFoundError during quota_yield when the victim is closed concurrently", async () => {
    let releaseHookStarted!: () => void;
    let resumeYieldHook!: () => void;
    const hookEntered = new Promise<void>((res) => {
      releaseHookStarted = res;
    });
    const gate = new Promise<void>((res) => {
      resumeYieldHook = res;
    });
    const onBeforeRelease = vi.fn(async (_record: unknown, reason: string) => {
      if (reason === "quota_yield") {
        releaseHookStarted();
        await gate;
      }
    });
    const { broker, store, advance } = setup({}, { onBeforeRelease });
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    advance(1_000);
    const s2 = await broker.ensure(req("u1", "s2"));

    const p3 = broker.ensure(req("u1", "s3"));
    await hookEntered;

    // Victim s2 is deleted concurrently via session_closed while quota_yield is pausing it.
    await expect(broker.release({ sessionId: "s2", reason: "session_closed" })).resolves.toMatchObject({
      status: "terminated",
    });
    resumeYieldHook();

    await expect(p3).resolves.toMatchObject({ reused: false, status: "bound" });
    expect((await store.get(s2.sandboxId))?.status).toBe("terminated");
    expect((await broker.hostOf("s3"))?.status).toBe("bound");
  });

  it("falls back to forced release during quota yield when pause fails after checkpoint failure", async () => {
    const checkpoint = vi.fn(async () => {
      throw new SandboxProviderError("CreateSandboxSnapshot failed: LimitExceeded.SandboxSnapshot: Current: 10, Max: 10");
    });
    const provider = new FakeSandboxProvider();
    provider.pause = vi.fn(async () => {
      throw new SandboxProviderError("PauseSandboxInstance failed: LimitExceeded.PausedInstance");
    });
    const { broker, store, advance } = setup({}, { checkpoints: { checkpoint } }, provider);
    const first = await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    advance(1_000);
    await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s2");

    await expect(broker.ensure(req("u1", "s3"))).rejects.toBeInstanceOf(SandboxQuotaExceededError);
    await broker.markIdle("s1");

    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false, status: "bound" });
    expect((await store.get(first.sandboxId))!).toMatchObject({ status: "terminated", releaseReason: "quota_yield" });
    // Secondary forced release skips calling checkpoint a second time for the same reclaim.
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(provider.destroyed).toContain("fake-1");
  });

  it("rejects the third session only when the other two are busy", async () => {
    const { broker, store } = setup();
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s1");
    await broker.markBusy("s2");

    const third = broker.ensure(req("u1", "s3"));
    await expect(third).rejects.toBeInstanceOf(SandboxQuotaExceededError);
    await expect(third).rejects.toMatchObject({
      httpStatus: 429,
      code: "sandbox_quota_exceeded",
      activeSessionIds: ["s1", "s2"],
    });
    expect(eventTypes(store)).toContain("quota_rejected");
  });

  it("keeps a sandbox that is running a turn when another conversation needs its slot", async () => {
    const { broker, store } = setup();
    const running = await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s1");
    const idle = (await store.findLiveBySession("s2"))!.id;

    // The slot comes from the idle sandbox, not the older one that is running a turn:
    // pausing that one would kill its turn.
    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false, status: "bound" });
    expect((await store.get(running.sandboxId))!.status).toBe("busy");
    expect((await store.get(idle))!.status).toBe("paused");

    // Once the turn is over, the same sandbox yields its slot again.
    await broker.markIdle("s1");
    await expect(broker.ensure(req("u1", "s2"))).resolves.toMatchObject({ reused: false });
    expect((await store.get(running.sandboxId))!.status).toBe("paused");
  });

  it("does not pause for quota a sandbox whose turn started after it was chosen as idle", async () => {
    const { broker, store, provider } = setup();
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    // The sandbox idle longest is the one that gives up its slot.
    const victimRecord = (await store.findLiveBySession("s1"))!;
    const victim = victimRecord.id;
    const pause = vi.spyOn(provider, "pause");

    // Between the choice and the pause, a prompt is accepted for the victim.
    const get = store.get.bind(store);
    const read = vi.spyOn(store, "get").mockImplementation(async (id: string) => {
      if (id === victim && (await get(id))?.status === "bound") {
        read.mockRestore();
        await broker.markBusy("s1");
      }
      return get(id);
    });

    // The turn keeps its sandbox: the yield is aborted and tried again on the
    // sandbox that is still idle, so the conversation asking for a slot gets one.
    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false });
    expect((await store.get(victim))!.status).toBe("busy");
    expect(pause).not.toHaveBeenCalledWith(victimRecord.providerRef);
  });

  it("does not pause for quota a sandbox whose turn starts while its checkpoint is being taken", async () => {
    const { broker, store, provider } = setup();
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    const victimRecord = (await store.findLiveBySession("s1"))!;
    const victim = victimRecord.id;
    const pause = vi.spyOn(provider, "pause");

    // The victim is read once when the pause is requested and once more right
    // before its instance is stopped; the turn starts in between.
    let reads = 0;
    const get = store.get.bind(store);
    const read = vi.spyOn(store, "get").mockImplementation(async (id: string) => {
      const record = await get(id);
      if (id === victim && ++reads === 2 && record?.status === "bound") {
        read.mockRestore();
        await broker.markBusy("s1");
        return get(id);
      }
      return record;
    });

    // Same invariant, one step later: the turn starts while the checkpoint is taken.
    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false });
    expect(pause).not.toHaveBeenCalledWith(victimRecord.providerRef);
    expect((await store.get(victim))!.status).toBe("busy");
  });

  it("treats a busy sandbox whose runtime answers nothing as idle after the plain idle time", async () => {
    const { broker, store, advance } = setup({}, { isTurnRunning: async () => null });
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    const unreachable = (await store.findLiveBySession("s1"))!.id;

    // Just started, or still inside the idle time: the slot stays taken.
    expect(await broker.settleStaleBusy()).toEqual([]);
    advance(600_000 - 1_000);
    expect((await broker.reapIdle()).released).toEqual([]);
    expect((await store.get(unreachable))!.status).toBe("busy");

    // Thirty minutes without an answer from the runtime: paused, disk kept, slot free.
    advance(2_000);
    expect((await broker.reapIdle()).released).toEqual([unreachable]);
    expect((await store.get(unreachable))!.status).toBe("paused");
    expect(store.events.find((event) => event.type === "paused")?.detail).toMatchObject({ reason: "idle_ttl" });
  });

  it("does not reclaim as idle a busy sandbox whose turn is still running", async () => {
    const { broker, store, advance } = setup({}, { isTurnRunning: async (record) => record.sessionId === "s1" });
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s1");
    await broker.markBusy("s2");
    const running = (await store.findLiveBySession("s1"))!.id;
    const silent = (await store.findLiveBySession("s2"))!.id;

    advance(4 * 600_000 + 1_000);
    const summary = await broker.reapIdle();

    expect(summary.released).toEqual([silent]);
    expect((await store.get(running))!.status).toBe("busy");
    expect((await store.get(silent))!.status).toBe("paused");
  });

  it("goes back to busy when a new turn starts while the sandbox is being made idle", async () => {
    const answers: Array<boolean | null> = [false, true, false];
    const { broker, store } = setup({}, { isTurnRunning: async () => answers.shift() ?? null });
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    const sandboxId = (await store.findLiveBySession("s1"))!.id;

    await broker.settleTurn("s1");
    expect((await store.get(sandboxId))!.status).toBe("busy");
    expect(eventTypes(store).slice(-2)).toEqual(["idle", "busy"]);

    // The next settle finds the turn over and nothing new started.
    await broker.settleTurn("s1");
    expect((await store.get(sandboxId))!.status).toBe("bound");
  });

  it("frees a busy sandbox only once its runtime says the turn is over", async () => {
    let running: boolean | null = true;
    const asked: string[] = [];
    const { broker, store } = setup({}, {
      isTurnRunning: async (record) => {
        asked.push(record.sessionId);
        return running;
      },
    });
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    const sandboxId = (await store.findLiveBySession("s1"))!.id;

    // A queued or newer prompt may still be running in the same sandbox.
    await broker.settleTurn("s1");
    expect((await store.get(sandboxId))!.status).toBe("busy");
    // Not knowing is not knowing it is idle.
    running = null;
    await broker.settleTurn("s1");
    expect((await store.get(sandboxId))!.status).toBe("busy");

    running = false;
    await broker.settleTurn("s1");
    expect((await store.get(sandboxId))!.status).toBe("bound");
    expect(eventTypes(store)).toContain("idle");

    await broker.settleTurn("s1");
    // Three settles, and one more question after each of the two that found the turn over.
    expect(asked).toEqual(["s1", "s1", "s1", "s1"]);
  });

  it("frees a busy sandbox after a turn when the runtime cannot be asked", async () => {
    const { broker, store } = setup();
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    await broker.settleTurn("s1");
    expect((await store.findLiveBySession("s1"))!.status).toBe("bound");
  });

  it("maintenance frees a busy sandbox whose turn no longer runs, and leaves a running one alone", async () => {
    const { broker, store, advance } = setup({}, { isTurnRunning: async (record) => record.sessionId !== "s1" });
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s1");
    await broker.markBusy("s2");
    const finished = (await store.findLiveBySession("s1"))!.id;
    const stillRunning = (await store.findLiveBySession("s2"))!.id;

    // A turn that just started is left to the Gateway that follows it.
    expect(await broker.settleStaleBusy()).toEqual([]);
    expect((await store.get(finished))!.status).toBe("busy");

    advance(60_000);
    expect(await broker.settleStaleBusy()).toEqual([finished]);
    expect((await store.get(finished))!.status).toBe("bound");
    expect((await store.get(stillRunning))!.status).toBe("busy");
  });

  it("frees the slot after release so a new session can start", async () => {
    const { broker } = setup();
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    await broker.release({ sessionId: "s1", reason: "user" });

    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false });
  });

  it("counts quota per user, not globally", async () => {
    const { broker } = setup();
    await broker.ensure(req("u1", "a1"));
    await broker.ensure(req("u1", "a2"));
    await expect(broker.ensure(req("u2", "b1"))).resolves.toMatchObject({ status: "bound" });
  });

  it("lets exactly two of three simultaneous new sessions through", async () => {
    const { broker, provider } = setup();
    provider.createDelayMs = 20;
    const results = await Promise.allSettled([
      broker.ensure(req("u1", "s1")),
      broker.ensure(req("u1", "s2")),
      broker.ensure(req("u1", "s3")),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(SandboxQuotaExceededError);
  });

  it("creates only one sandbox when the same session is ensured twice at once", async () => {
    const { broker, provider } = setup();
    provider.createDelayMs = 20;
    const [a, b] = await Promise.all([broker.ensure(req("u1", "s1")), broker.ensure(req("u1", "s1"))]);

    expect(a.sandboxId).toBe(b.sandboxId);
    expect(provider.created).toHaveLength(1);
  });

  it("refuses a session that is bound to another user (tenant isolation)", async () => {
    const { broker } = setup();
    await broker.ensure(req("u1", "shared"));
    await expect(broker.ensure(req("u2", "shared"))).rejects.toBeInstanceOf(SandboxOwnershipError);
  });

  it("returns 503 when the platform-wide cap is reached with active busy hosts", async () => {
    const { broker } = setup({ SANDBOX_MAX_INSTANCES: "2" });
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u2", "s2"));
    await expect(broker.platformCapacity()).resolves.toEqual({ activeCount: 2, limit: 2, idleCount: 2 });
    await broker.markBusy("s1");
    await broker.markBusy("s2");
    await expect(broker.platformCapacity()).resolves.toEqual({ activeCount: 2, limit: 2, idleCount: 0 });
    await expect(broker.ensure(req("u3", "s3"))).rejects.toMatchObject({
      name: "SandboxCapacityError",
      code: "sandbox_capacity",
      limit: 2,
      active: 2,
    });
  });

  it("yields the oldest idle sandbox across users when platform-wide cap is reached", async () => {
    const { broker, store, advance } = setup({ SANDBOX_MAX_INSTANCES: "2" });
    const first = await broker.ensure(req("u1", "s1"));
    advance(1_000);
    await broker.ensure(req("u2", "s2"));
    await broker.markBusy("s2");

    await expect(broker.ensure(req("u3", "s3"))).resolves.toMatchObject({ status: "bound", reused: false });
    expect((await store.get(first.sandboxId))!).toMatchObject({ status: "paused" });
    expect((await broker.hostOf("s2"))!).toMatchObject({ status: "busy" });
  });

  it("prevents concurrent ensures from different users from overshooting maxInstances", async () => {
    const { broker, provider } = setup({ SANDBOX_MAX_INSTANCES: "2" });
    provider.createDelayMs = 20;
    const settled = await Promise.allSettled([
      broker.ensure(req("u1", "s1")),
      broker.ensure(req("u2", "s2")),
      broker.ensure(req("u3", "s3")),
    ]);
    const ok = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(SandboxCapacityError);
  });

  it("marks a failed create as failed and frees its slot", async () => {
    const { broker, provider, store } = setup();
    provider.failNext = 1;

    await expect(broker.ensure(req("u1", "s1"))).rejects.toBeInstanceOf(SandboxProviderError);
    expect([...store.records.values()][0].status).toBe("failed");
    expect(eventTypes(store)).toContain("create_failed");

    await expect(broker.ensure(req("u1", "s1"))).resolves.toMatchObject({ status: "bound" });
  });

  it("times out a create that hangs, without leaving a reserved slot", async () => {
    const { broker, provider, store } = setup({ SANDBOX_CREATE_TIMEOUT_SEC: "5" });
    provider.hang = true;
    vi.useFakeTimers();
    try {
      const pending = broker.ensure(req("u1", "s1"));
      const assertion = expect(pending).rejects.toThrow(/did not become ready within 5s/);
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
    expect(await store.countByStatus(["creating", "bound", "busy"], "u1")).toBe(0);
  });

  it("opens the circuit after repeated create failures and returns 503 quickly", async () => {
    const { broker, provider, store, advance } = setup();
    provider.failNext = 4;
    for (let i = 0; i < 4; i += 1) {
      await expect(broker.ensure(req(`u${i}`, `s${i}`))).rejects.toBeInstanceOf(SandboxProviderError);
    }
    const created = provider.created.length;

    await expect(broker.ensure(req("u9", "s9"))).rejects.toBeInstanceOf(SandboxCircuitOpenError);
    expect(provider.created).toHaveLength(created);
    expect(eventTypes(store)).toContain("circuit_open");

    advance(61_000);
    await expect(broker.ensure(req("u9", "s9"))).resolves.toMatchObject({ status: "bound" });
  });

  it("gives each sandbox its own relay token and password, never the platform keys (S7)", async () => {
    const credentials = createSandboxCredentials({ relayKey: "platform-relay-key", opencodePassword: "platform-password" })!;
    const { broker, provider } = setup({}, { credentials });
    const a = await broker.ensure(req("u1", "s1", { runtimeEnv: { INNOSCALE_RELAY_BASE_URL: "http://relay/v1" } }));
    const b = await broker.ensure(req("u2", "s2"));
    const [envA, envB] = provider.created.map((c) => c.env ?? {});

    expect(Object.values(envA)).not.toContain("platform-relay-key");
    expect(Object.values(envA)).not.toContain("platform-password");
    expect(envA.INNOSCALE_RELAY_BASE_URL).toBe("http://relay/v1");
    expect(envA.INNOSCALE_RELAY_API_KEY).toBe(envA.INNOSCALE_RELAY_KEY);
    expect(envA.OPENCODE_SERVER_PASSWORD).toBe(envA.OPENCODE_PASSWORD);
    expect(envA.INNOSCALE_RELAY_KEY).not.toBe(envB.INNOSCALE_RELAY_KEY);
    expect(envA.OPENCODE_PASSWORD).not.toBe(envB.OPENCODE_PASSWORD);

    const claims = verifyRelayToken("platform-relay-key", envA.INNOSCALE_RELAY_KEY, Date.parse("2026-12-01T00:00:00.000Z"));
    expect(claims).toMatchObject({ sid: a.sandboxId, uid: "u1" });
    expect(claims!.exp * 1000).toBe(Date.parse("2026-12-02T00:00:00.000Z"));
    expect(verifyRelayToken("platform-relay-key", envB.INNOSCALE_RELAY_KEY, Date.parse("2026-12-01T00:00:00.000Z"))!.sid).toBe(b.sandboxId);
  });

  it("replaces a sandbox from its checkpoint once its credentials are about to expire", async () => {
    const credentials = createSandboxCredentials({ relayKey: "k", opencodePassword: "p", ttlSec: 3600 })!;
    const { broker, provider, store, advance } = setup({}, { credentials });
    const first = await broker.ensure(req("u1", "s1"));
    advance(30 * 60 * 1000);
    expect((await broker.ensure(req("u1", "s1"))).sandboxId).toBe(first.sandboxId);

    advance(25 * 60 * 1000); // 55 min: inside the last 6 minutes of a 1 h token
    const replaced = await broker.ensure(req("u1", "s1"));
    expect(replaced.sandboxId).not.toBe(first.sandboxId);
    const old = (await store.get(first.sandboxId))!;
    expect(old.status).toBe("terminated");
    expect(old.releaseReason).toBe("credentials_expired");
    expect(provider.destroyed).toContain(old.providerRef);
    expect(provider.created).toHaveLength(2);
  });

  it("replaces a sandbox whose credentials came from rotated keys, or from before per-sandbox credentials", async () => {
    const before = createSandboxCredentials({ relayKey: "old-key", opencodePassword: "p" })!;
    const after = createSandboxCredentials({ relayKey: "new-key", opencodePassword: "p" })!;
    const store = new MemorySandboxStore();
    const provider = new FakeSandboxProvider();
    const legacy = setup({}, { store, credentials: undefined }, provider);
    const noCredentials = await legacy.broker.ensure(req("u1", "s0"));
    const old = setup({}, { store, credentials: before }, provider);
    const first = await old.broker.ensure(req("u1", "s1"));

    const rotated = setup({}, { store, credentials: after }, provider);
    const second = await rotated.broker.ensure(req("u1", "s1"));
    const third = await rotated.broker.ensure(req("u1", "s0"));
    expect(second.sandboxId).not.toBe(first.sandboxId);
    expect(third.sandboxId).not.toBe(noCredentials.sandboxId);
    expect((await store.get(first.sandboxId))!.releaseReason).toBe("credentials_expired");
    expect((await store.get(noCredentials.sandboxId))!.releaseReason).toBe("credentials_expired");
    expect((await store.get(second.sandboxId))!.credentialKeyId).toBe(after.keyId);
    expect(verifyRelayToken("new-key", provider.created.at(-1)!.env!.INNOSCALE_RELAY_KEY, Date.parse("2026-12-01T00:00:00.000Z"))).not.toBeNull();
  });

  it("forces the replacement through when the old sandbox cannot be checkpointed", async () => {
    const credentials = createSandboxCredentials({ relayKey: "k", ttlSec: 3600 })!;
    const checkpoints: CheckpointHooks = { checkpoint: vi.fn().mockRejectedValue(new Error("disk full")) };
    const { broker, store, advance } = setup({}, { credentials, checkpoints });
    const first = await broker.ensure(req("u1", "s1"));
    advance(3600 * 1000);
    const replaced = await broker.ensure(req("u1", "s1"));
    expect(replaced.sandboxId).not.toBe(first.sandboxId);
    expect((await store.get(first.sandboxId))!.status).toBe("terminated");
  });

  it("does not wake a paused sandbox whose credentials expired; continue starts a new one", async () => {
    const credentials = createSandboxCredentials({ relayKey: "k", ttlSec: 3600 })!;
    const { broker, store, provider, advance } = setup({}, { credentials });
    const first = await broker.ensure(req("u1", "s1"));
    await broker.pause({ sessionId: "s1", reason: "idle_ttl", force: true });
    advance(3600 * 1000);

    await expect(broker.wake("s1")).rejects.toBeInstanceOf(SandboxNotFoundError);
    expect((await store.get(first.sandboxId))!.releaseReason).toBe("credentials_expired");
    const fresh = await broker.ensure(req("u1", "s1"));
    expect(fresh.sandboxId).not.toBe(first.sandboxId);
    expect(provider.created).toHaveLength(2);
  });

  it("releases every live sandbox of a suspended user, paused ones too, and leaves other users alone", async () => {
    const checkpoint = vi.fn().mockResolvedValue({ checkpointId: "cp-1" });
    const { broker, store } = setup({}, { checkpoints: { checkpoint } });
    const bound = await broker.ensure(req("u1", "s1"));
    const paused = await broker.ensure(req("u1", "s2"));
    await broker.pause({ sessionId: "s2", reason: "idle_ttl", force: true });
    const other = await broker.ensure(req("u2", "s3"));
    const before = checkpoint.mock.calls.length;

    expect(await broker.releaseAllForUser("u1", "billing_suspended", "suspended")).toBe(2);

    for (const id of [bound.sandboxId, paused.sandboxId]) {
      const row = (await store.get(id))!;
      expect(row.status).toBe("terminated");
      expect(row.releaseReason).toBe("billing_suspended");
    }
    // Only the bound one: pausing already checkpointed the other.
    expect(checkpoint.mock.calls.length - before).toBe(1);
    expect((await store.get(other.sandboxId))!.status).toBe("bound");
    await expect(broker.wake("s2")).rejects.toBeInstanceOf(SandboxNotFoundError);
    expect(await broker.releaseAllForUser("u1", "billing_suspended", "again")).toBe(0);
  });

  it("releases a suspended user's sandbox even when its checkpoint fails", async () => {
    const checkpoint = vi.fn().mockRejectedValue(new Error("disk full"));
    const { broker, store } = setup({}, { checkpoints: { checkpoint } });
    const first = await broker.ensure(req("u1", "s1"));
    expect(await broker.releaseAllForUser("u1", "billing_suspended", "suspended")).toBe(1);
    expect((await store.get(first.sandboxId))!.status).toBe("terminated");
  });

  it("replaces a sandbox whose runtime died instead of returning a dead endpoint", async () => {
    const { broker, provider, store } = setup();
    const first = await broker.ensure(req("u1", "s1"));
    provider.kill((await store.get(first.sandboxId))!.providerRef!);

    const second = await broker.ensure(req("u1", "s1"));
    expect(second.sandboxId).not.toBe(first.sandboxId);
    expect((await store.get(first.sandboxId))!.status).toBe("failed");
  });

  it("refuses long-lived platform secrets in the runtime env", async () => {
    const { broker, provider } = setup();
    await expect(
      broker.ensure(req("u1", "s1", { runtimeEnv: { DEEPSEEK_API_KEY: "sk-x" } })),
    ).rejects.toBeInstanceOf(SandboxConfigError);
    await expect(
      broker.ensure(req("u1", "s1", { runtimeEnv: { COS_SECRET_ID: "x" } })),
    ).rejects.toBeInstanceOf(SandboxConfigError);
    await broker.ensure(req("u1", "s1", { runtimeEnv: { INNOSCALE_RELAY_TOKEN: "short-lived", TZ: "UTC" } }));
    expect(provider.created[0].env).toEqual({ INNOSCALE_RELAY_TOKEN: "short-lived", TZ: "UTC" });
  });

  it("returns the provider's endpoint auth headers and refreshes them on request", async () => {
    const provider = new FakeSandboxProvider();
    let n = 0;
    (provider as unknown as { accessHeaders: () => Promise<Record<string, string>> }).accessHeaders = async () => ({ "X-Access-Token": `t${++n}` });
    const { broker } = setup({}, {}, provider);
    await expect(broker.ensure(req("u1", "s1"))).resolves.toMatchObject({ endpointHeaders: { "X-Access-Token": "t1" } });
    await expect(broker.endpointHeaders("s1", "u1")).resolves.toEqual({ "X-Access-Token": "t2" });
    await expect(broker.endpointHeaders("s1", "u2")).rejects.toBeInstanceOf(SandboxNotFoundError);
  });

  it("is disabled when SANDBOX_MODE=off", async () => {
    const { broker } = setup({ SANDBOX_MODE: "off" });
    await expect(broker.ensure(req("u1", "s1"))).rejects.toBeInstanceOf(SandboxDisabledError);
  });
});

describe("SandboxBroker.release and pause", () => {
  it("records checkpoint_skipped when no checkpoint hooks are configured, then destroys", async () => {
    const { broker, provider, store } = setup();
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    const providerRef = (await store.get(sandboxId))!.providerRef!;

    await expect(broker.release({ sessionId: "s1", reason: "user" })).resolves.toMatchObject({ status: "terminated" });
    expect(provider.destroyed).toContain(providerRef);
    expect((await store.get(sandboxId))!).toMatchObject({ status: "terminated", releaseReason: "user" });
    expect(eventTypes(store)).toEqual(expect.arrayContaining(["checkpoint_skipped", "released"]));
  });

  it("checkpoints before releasing and stores the checkpoint id (F5)", async () => {
    const hooks: CheckpointHooks = { checkpoint: vi.fn(async () => ({ checkpointId: "cp-1" })) };
    const { broker, store } = setup({}, { checkpoints: hooks });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));

    await expect(broker.release({ sessionId: "s1", reason: "admin_reclaim" })).resolves.toMatchObject({ checkpointId: "cp-1" });
    expect(hooks.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ reason: "pre_reclaim", providerSnapshot: true }));
    expect((await store.get(sandboxId))!.lastCheckpointId).toBe("cp-1");
  });

  it("frees the last checkpoint's provider state once the session is closed for good", async () => {
    const forget = vi.fn(async () => undefined);
    const hooks: CheckpointHooks = { checkpoint: async () => ({ checkpointId: "cp-1" }), forget };
    const { broker } = setup({}, { checkpoints: hooks });
    await broker.ensure(req("u1", "s1"));

    await broker.release({ sessionId: "s1", reason: "session_closed" });
    expect(forget).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", sessionId: "s1" }));
  });

  it("keeps the checkpoint when the release is only a reclaim the session can resume from", async () => {
    const forget = vi.fn(async () => undefined);
    const hooks: CheckpointHooks = { checkpoint: async () => ({ checkpointId: "cp-1" }), forget };
    const { broker } = setup({}, { checkpoints: hooks });
    await broker.ensure(req("u1", "s1"));

    await broker.release({ sessionId: "s1", reason: "idle_ttl" });
    expect(forget).not.toHaveBeenCalled();
  });

  it("releases even when freeing the closed session's checkpoint state throws", async () => {
    const hooks: CheckpointHooks = {
      checkpoint: async () => ({ checkpointId: "cp-1" }),
      forget: vi.fn(async () => { throw new Error("ags down"); }),
    };
    const { broker, store } = setup({}, { checkpoints: hooks });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));

    await expect(broker.release({ sessionId: "s1", reason: "session_closed" })).resolves.toMatchObject({ status: "terminated" });
    expect((await store.get(sandboxId))!.status).toBe("terminated");
  });

  it("skips creating a new L2 checkpoint when deleting a running (busy) session with session_closed, while still forgetting prior snapshots", async () => {
    const checkpoint = vi.fn(async () => {
      throw new SandboxProviderError("CreateSandboxSnapshot failed: AuthFailure.UnauthorizedOperation");
    });
    const forget = vi.fn(async () => undefined);
    const onBeforeRelease = vi.fn(async () => undefined);
    const hooks: CheckpointHooks = { checkpoint, forget };
    const { broker, provider, store } = setup({}, { checkpoints: hooks, onBeforeRelease });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");

    await expect(broker.release({ sessionId: "s1", reason: "session_closed" })).resolves.toMatchObject({
      status: "terminated",
      checkpointId: null,
    });
    expect(checkpoint).not.toHaveBeenCalled();
    expect(onBeforeRelease).not.toHaveBeenCalled();
    expect(forget).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", sessionId: "s1" }));
    expect((await store.get(sandboxId))!).toMatchObject({ status: "terminated", releaseReason: "session_closed" });
    expect(provider.destroyed).toContain("fake-1");
  });

  it("allows releasing a creating sandbox for session_closed while still blocking non-forced user release", async () => {
    const provider = new FakeSandboxProvider();
    provider.hang = true;
    const { broker, store } = setup({ SANDBOX_CREATE_TIMEOUT_SEC: "5" }, {}, provider);
    vi.useFakeTimers();
    const pending = broker.ensure(req("u1", "s1")).catch(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(10);
      await expect(broker.release({ sessionId: "s1", reason: "user" })).rejects.toMatchObject({ code: "sandbox_starting" });
      const released = await broker.release({ sessionId: "s1", reason: "session_closed" });
      expect(released).toMatchObject({ status: "terminated" });
      expect((await store.get(released.sandboxId))!).toMatchObject({
        sessionId: "s1",
        status: "terminated",
        releaseReason: "session_closed",
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the sandbox when the checkpoint fails, unless forced", async () => {
    const hooks: CheckpointHooks = { checkpoint: vi.fn(async () => { throw new Error("cos down"); }) };
    const { broker, provider, store } = setup({}, { checkpoints: hooks });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));

    await expect(broker.release({ sessionId: "s1", reason: "idle_ttl" })).rejects.toBeInstanceOf(SandboxCheckpointError);
    expect((await store.get(sandboxId))!.status).toBe("bound");
    expect(provider.destroyed).toHaveLength(0);

    await expect(broker.release({ sessionId: "s1", reason: "admin_reclaim", force: true })).resolves.toMatchObject({ status: "terminated" });
  });

  it("runs the before-release hook but never lets it block the release", async () => {
    const onBeforeRelease = vi.fn(async () => { throw new Error("memory store unavailable"); });
    const { broker } = setup({}, { onBeforeRelease });
    await broker.ensure(req("u1", "s1"));

    await expect(broker.release({ sessionId: "s1", reason: "user" })).resolves.toMatchObject({ status: "terminated" });
    expect(onBeforeRelease).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }), "user", { terminal: true });
  });

  it("pauses without taking a provider snapshot", async () => {
    const hooks: CheckpointHooks = { checkpoint: vi.fn(async () => ({ checkpointId: "cp-1" })) };
    const { broker } = setup({}, { checkpoints: hooks });
    await broker.ensure(req("u1", "s1"));

    await expect(broker.pause({ sessionId: "s1", reason: "idle_ttl" })).resolves.toMatchObject({ status: "paused", checkpointId: "cp-1" });
    expect(hooks.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ reason: "pre_reclaim", providerSnapshot: false }));
  });

  it("runs the before-release hook before pause and still pauses when the hook fails", async () => {
    const order: string[] = [];
    const provider = new FakeSandboxProvider();
    const pause = provider.pause!.bind(provider);
    provider.pause = async (providerRef) => {
      order.push("pause");
      await pause(providerRef);
    };
    const onBeforeRelease = vi.fn(async () => {
      order.push("hook");
      throw new Error("cos down");
    });
    const { broker } = setup({}, { onBeforeRelease }, provider);
    const { sandboxId } = await broker.ensure(req("u1", "s1"));

    await expect(broker.pause({ sessionId: "s1", reason: "idle_ttl" })).resolves.toMatchObject({ status: "paused" });
    expect(order).toEqual(["hook", "pause"]);
    expect(onBeforeRelease).toHaveBeenCalledWith(expect.objectContaining({ id: sandboxId }), "idle_ttl");
    expect([...provider.instances.values()][0]?.running).toBe(false);
  });

  it("keeps a new turn busy when it starts during the previous turn's history export", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { broker, store } = setup({}, {
      onIdle: async () => {
        started.resolve();
        await resume.promise;
      },
    });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");
    const oldIdle = broker.markIdle("s1");
    await started.promise;
    await broker.markBusy("s1");
    resume.resolve();
    await oldIdle;
    expect((await store.get(sandboxId))?.status).toBe("busy");
    expect(eventTypes(store)).not.toContain("idle");

    await broker.markIdle("s1");
    expect((await store.get(sandboxId))?.status).toBe("bound");
    expect(eventTypes(store).filter((type) => type === "idle")).toHaveLength(1);
  });

  it("runs the idle hook before transitioning busy -> bound so quota_yield cannot preempt mid-export", async () => {
    const statusesDuringIdleHook: string[] = [];
    const onIdle = vi.fn(async (record) => {
      const current = await store.get(record.id);
      statusesDuringIdleHook.push(current?.status ?? "missing");
      throw new Error("cos down");
    });
    const { broker, store } = setup({}, { onIdle });
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");

    await broker.markIdle("s1");
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(statusesDuringIdleHook).toEqual(["busy"]);
    expect(onIdle).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }));

    await broker.markIdle("s1");
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it.each(["release", "pause"] as const)("keeps AGS transcript access during %s without reopening the gateway", async (action) => {
    const accessHeaders = vi.fn(async (_ref: string, options?: { forceRefresh?: boolean }) =>
      ({ "X-Access-Token": options?.forceRefresh ? "fresh" : "cached" }));
    const provider = Object.assign(new FakeSandboxProvider(), { accessHeaders });
    const observed: unknown[] = [];
    const { broker } = setup({}, {
      onBeforeRelease: async (record) => {
        // The hook is best effort: make assertions outside it so failures cannot be swallowed.
        observed.push(await broker.endpointHeaders(record.sessionId, "u1").catch((e: Error) => e));
        observed.push(await broker.transcriptHeaders(record));
        observed.push(await broker.transcriptHeaders(record, { forceRefresh: true }));
        observed.push(await broker.transcriptHeaders({ ...record, id: "stale" }).catch((e: Error) => e));
      },
    }, provider);
    await broker.ensure(req("u1", "s1"));
    if (action === "release") await broker.release({ sessionId: "s1", reason: "user" });
    else await broker.pause({ sessionId: "s1", reason: "idle_ttl" });
    expect(observed).toEqual([
      // Pause exports before its state change. Release already owns the shutdown claim.
      action === "release" ? expect.any(SandboxNotFoundError) : { "X-Access-Token": "cached" },
      { "X-Access-Token": "cached" },
      { "X-Access-Token": "fresh" }, expect.any(SandboxNotFoundError),
    ]);
    expect(accessHeaders).toHaveBeenCalledWith("fake-1", { forceRefresh: true });
  });

  it("forwards forceRefresh from endpointHeaders to provider.accessHeaders", async () => {
    const accessHeaders = vi.fn(async () => ({ "X-Access-Token": "fresh" }));
    const provider = Object.assign(new FakeSandboxProvider(), { accessHeaders });
    const { broker } = setup({}, {}, provider);
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");

    await expect(broker.endpointHeaders("s1", undefined, { forceRefresh: true })).resolves.toEqual({
      "X-Access-Token": "fresh",
    });
    expect(accessHeaders).toHaveBeenCalledWith("fake-1", { forceRefresh: true });
  });

  it("does not let a user release another user's sandbox", async () => {
    const { broker } = setup();
    await broker.ensure(req("u1", "s1"));
    await expect(broker.release({ sessionId: "s1", userId: "u2", reason: "user" })).rejects.toBeInstanceOf(SandboxNotFoundError);
  });

  it("pauses without counting against the quota and resumes the same sandbox", async () => {
    const { broker, provider } = setup();
    const first = await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });

    // Paused s1 does not hold a slot.
    await broker.ensure(req("u1", "s3"));
    await broker.release({ sessionId: "s3", reason: "user" });

    const resumed = await broker.ensure(req("u1", "s1"));
    expect(resumed).toMatchObject({ sandboxId: first.sandboxId, runtimeStatus: "resumed" });
    expect(provider.created.filter((c) => c.sessionId === "s1")).toHaveLength(1);
  });

  it("wakes a paused sandbox without creating another, and refuses when nothing is left to resume", async () => {
    const { broker, provider, store } = setup();
    const first = await broker.ensure(req("u1", "s1"));
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });
    expect((await store.get(first.sandboxId))!.endpoint).toBeNull();

    const woken = await broker.wake("s1");
    expect(woken).toMatchObject({ sandboxId: first.sandboxId, runtimeStatus: "resumed", reused: false });
    expect(woken.endpoint).toMatch(/^http:\/\//);
    expect((await store.get(first.sandboxId))!).toMatchObject({ status: "bound" });
    expect(provider.created.filter((c) => c.sessionId === "s1")).toHaveLength(1);

    await broker.release({ sessionId: "s1", reason: "user" });
    await expect(broker.wake("s1")).rejects.toBeInstanceOf(SandboxNotFoundError);
    expect(provider.created).toHaveLength(1);
  });

  it("recreates a fresh sandbox via ensure when a paused instance vanished, while wake refuses to create", async () => {
    const { broker, provider, store } = setup();
    const first = await broker.ensure(req("u1", "s1"));
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });

    // Simulate external deletion (e.g. host cleanup or expired paused AGS instance).
    provider.instances.delete("fake-1");
    provider.resume = vi.fn(async () => {
      throw new Error("docker start failed: Error response from daemon: No such container: fake-1");
    });

    await expect(broker.wake("s1")).rejects.toBeInstanceOf(SandboxProviderError);
    expect((await store.get(first.sandboxId))!.status).toBe("failed");

    // Seed a second paused sandbox that vanishes before ensure() resumes it.
    const second = await broker.ensure(req("u1", "s2"));
    await broker.pause({ sessionId: "s2", reason: "idle_ttl" });
    provider.instances.delete("fake-2");

    const recreated = await broker.ensure(req("u1", "s2"));
    expect(recreated.sandboxId).not.toBe(second.sandboxId);
    expect(recreated.status).toBe("bound");
    expect(recreated.reused).toBe(false);
    expect((await store.get(second.sandboxId))!.status).toBe("failed");
    expect((await store.get(recreated.sandboxId))!.status).toBe("bound");
  });

  it("wakes a paused sandbox by yielding an idle slot at the active cap", async () => {
    const { broker, store, advance } = setup();
    const first = await broker.ensure(req("u1", "s1"));
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });
    const idle = await broker.ensure(req("u1", "s2"));
    advance(1_000);
    await broker.ensure(req("u1", "s3"));

    await expect(broker.wake("s1")).resolves.toMatchObject({
      sandboxId: first.sandboxId,
      runtimeStatus: "resumed",
    });
    expect((await store.get(idle.sandboxId))!).toMatchObject({ status: "paused" });
  });

  it("does not wake a paused sandbox when the other active sandboxes are busy", async () => {
    const { broker } = setup();
    await broker.ensure(req("u1", "s1"));
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });
    await broker.ensure(req("u1", "s2"));
    await broker.ensure(req("u1", "s3"));
    await broker.markBusy("s2");
    await broker.markBusy("s3");

    await expect(broker.wake("s1")).rejects.toBeInstanceOf(SandboxQuotaExceededError);
  });

  it("hands the latest checkpoint's state to the new sandbox and reports restored", async () => {
    const state = Buffer.from("tar-bytes");
    const hooks: CheckpointHooks = {
      checkpoint: async () => ({ checkpointId: "cp-9" }),
      load: vi.fn(async () => ({ checkpointId: "cp-9", state, manifest: {}, providerState: { kind: "ags-snapshot", snapshotId: "snap-9" } })),
      verify: vi.fn(async () => ({ ok: true, notes: [] })),
      consume: vi.fn(async () => {}),
    };
    const provider = new FakeSandboxProvider("docker", false);
    const { broker } = setup({}, { checkpoints: hooks }, provider);

    await expect(broker.ensure(req("u1", "s1"))).resolves.toMatchObject({
      runtimeStatus: "restored",
      checkpointId: "cp-9",
      restoreNotes: [],
    });
    expect(hooks.load).toHaveBeenCalledWith({ userId: "u1", workspaceId: "ws-u1", sessionId: "s1" });
    expect(provider.created[0].initialState).toBe(state);
    // The snapshot the instance was started from no longer exists; the checkpoint must stop offering it.
    expect(hooks.consume).toHaveBeenCalledExactlyOnceWith({ checkpointId: "cp-9", state, manifest: {}, providerState: { kind: "ags-snapshot", snapshotId: "snap-9" } });
  });

  it("tells why a live sandbox runs without the state of its last checkpoint", async () => {
    const hooks: CheckpointHooks = {
      checkpoint: async () => ({ checkpointId: "cp-gone" }),
      load: async () => ({ checkpointId: "cp-gone", state: null, manifest: {}, providerState: { kind: "ags-snapshot", snapshotId: "snap-deleted" } }),
    };
    const provider = new FakeSandboxProvider("docker", false);
    const create = provider.create.bind(provider);
    provider.create = vi.fn(async (input, signal) => {
      if (input.restoreState) throw new Error("ResourceUnavailable.SandboxSnapshot: Snapshot snap-deleted is not ACTIVE");
      return create(input, signal);
    });
    const { broker } = setup({}, { checkpoints: hooks }, provider);

    expect(await broker.restoreNotice("s1")).toBeNull();
    await broker.ensure(req("u1", "s1"));
    expect(await broker.restoreNotice("s1")).toMatch(/^The last checkpoint could not be loaded: Restoring the checkpoint failed: .*not ACTIVE$/);

    // The notice belongs to the sandbox that lost the state, not to the session.
    await broker.release({ sessionId: "s1", reason: "user", force: true });
    expect(await broker.restoreNotice("s1")).toBeNull();
  });

  it("returns a usable but degraded sandbox when the checkpoint cannot be loaded or verified", async () => {
    const load = vi.fn();
    const verify = vi.fn();
    const hooks: CheckpointHooks = { checkpoint: async () => ({ checkpointId: "cp" }), load, verify };
    const { broker, store } = setup({}, { checkpoints: hooks }, new FakeSandboxProvider("docker", false));

    load.mockRejectedValueOnce(new Error("cos timeout"));
    const a = await broker.ensure(req("u1", "s1"));
    expect(a).toMatchObject({ status: "bound", runtimeStatus: "degraded" });
    expect(a.restoreNotes[0]).toMatch(/could not be loaded: cos timeout/);

    await broker.release({ sessionId: "s1", reason: "user" });
    load.mockResolvedValueOnce({ checkpointId: "cp-2", state: null, manifest: {} });
    verify.mockResolvedValueOnce({ ok: false, notes: ["2 workspace files from the checkpoint are missing"] });
    const b = await broker.ensure(req("u1", "s1"));
    expect(b).toMatchObject({ runtimeStatus: "degraded", checkpointId: "cp-2", restoreNotes: ["2 workspace files from the checkpoint are missing"] });
    expect((await store.get(b.sandboxId))!.statusDetail).toMatch(/restore_degraded/);
  });

  it("starts a fresh, degraded sandbox when the checkpoint's provider state cannot be restored", async () => {
    const hooks: CheckpointHooks = {
      checkpoint: async () => ({ checkpointId: "cp-gone" }),
      load: async () => ({ checkpointId: "cp-gone", state: null, manifest: {}, providerState: { kind: "ags-snapshot", snapshotId: "snap-deleted" } }),
    };
    const provider = new FakeSandboxProvider("docker", false);
    const create = provider.create.bind(provider);
    provider.create = vi.fn(async (input, signal) => {
      if (input.restoreState) throw new Error("ResourceUnavailable.SandboxSnapshot: Snapshot snap-deleted is not ACTIVE");
      return create(input, signal);
    });
    const { broker, store } = setup({}, { checkpoints: hooks }, provider);

    const ensured = await broker.ensure(req("u1", "s1"));

    expect(ensured).toMatchObject({ status: "bound", runtimeStatus: "degraded" });
    expect(ensured.restoreNotes[0]).toMatch(/Restoring the checkpoint failed: .*not ACTIVE/);
    expect(provider.create).toHaveBeenCalledTimes(2);
    expect(vi.mocked(provider.create).mock.calls[1][0].restoreState).toBeUndefined();
    expect((await store.get(ensured.sandboxId))!.statusDetail).toMatch(/restore_degraded/);
  });

  it("starts fresh when the session has no checkpoint", async () => {
    const hooks: CheckpointHooks = { checkpoint: async () => ({ checkpointId: "x" }), load: async () => null };
    const { broker } = setup({}, { checkpoints: hooks });
    await expect(broker.ensure(req("u1", "s1"))).resolves.toMatchObject({ runtimeStatus: "fresh", restoreNotes: [] });
  });
});

describe("SandboxBroker maintenance", () => {
  it("reclaims idle sandboxes after the TTL but not busy ones", async () => {
    const { broker, store, advance } = setup({}, {}, new FakeSandboxProvider("docker", false));
    const idle = await broker.ensure(req("u1", "s1"));
    const busy = await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s2");

    advance(601_000);
    const summary = await broker.reapIdle();

    expect(summary.released).toEqual([idle.sandboxId]);
    expect((await store.get(idle.sandboxId))!).toMatchObject({ status: "terminated", releaseReason: "idle_ttl" });
    expect((await store.get(busy.sandboxId))!.status).toBe("busy");
  });

  it("pauses idle sandboxes when the provider supports it", async () => {
    const { broker, store, advance } = setup();
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    advance(601_000);
    await broker.reapIdle();
    expect((await store.get(sandboxId))!.status).toBe("paused");
  });

  it("still reclaims idle sandboxes in reapIdle when checkpoint fails, falling back to release if pause also fails", async () => {
    const checkpoint = vi.fn(async () => {
      throw new SandboxProviderError("CreateSandboxSnapshot failed: AuthFailure.UnauthorizedOperation");
    });
    const ctx1 = setup({}, { checkpoints: { checkpoint } });
    const s1 = await ctx1.broker.ensure(req("u1", "s1"));
    ctx1.advance(601_000);
    const sum1 = await ctx1.broker.reapIdle();
    expect(sum1.released).toEqual([s1.sandboxId]);
    expect(sum1.failed).toEqual([]);
    expect((await ctx1.store.get(s1.sandboxId))!.status).toBe("paused");
    expect(checkpoint).toHaveBeenCalledTimes(1);

    const failProvider = new FakeSandboxProvider();
    failProvider.pause = vi.fn(async () => {
      throw new SandboxProviderError("PauseSandboxInstance denied");
    });
    const checkpoint2 = vi.fn(async () => {
      throw new SandboxProviderError("CreateSandboxSnapshot failed: AuthFailure.UnauthorizedOperation");
    });
    const ctx2 = setup({}, { checkpoints: { checkpoint: checkpoint2 } }, failProvider);
    const s2 = await ctx2.broker.ensure(req("u1", "s2"));
    ctx2.advance(601_000);
    const sum2 = await ctx2.broker.reapIdle();
    expect(sum2.released).toEqual([s2.sandboxId]);
    expect(sum2.failed).toEqual([]);
    expect((await ctx2.store.get(s2.sandboxId))!).toMatchObject({ status: "terminated", releaseReason: "idle_ttl" });
    expect(checkpoint2).toHaveBeenCalledTimes(1);
  });

  it("releases a paused sandbox for good once the paused TTL passes", async () => {
    const { broker, store, advance } = setup({ SANDBOX_PAUSED_TTL_SEC: "3600" });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    advance(601_000);
    await broker.reapIdle();
    expect((await store.get(sandboxId))!.status).toBe("paused");

    advance(3_600_000);
    const summary = await broker.reapIdle();

    expect(summary.pausedReleased).toEqual([sandboxId]);
    expect((await store.get(sandboxId))!).toMatchObject({ status: "terminated", releaseReason: "paused_ttl" });
  });

  it("leaves a paused sandbox alone while it is still inside the paused TTL", async () => {
    const { broker, store, advance } = setup({ SANDBOX_PAUSED_TTL_SEC: "3600" });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    advance(601_000);
    await broker.reapIdle();

    advance(600_000);
    expect((await broker.reapIdle()).pausedReleased).toEqual([]);
    expect((await store.get(sandboxId))!.status).toBe("paused");
  });

  it("frees the checkpoint of a sandbox the paused TTL reaped", async () => {
    const forget = vi.fn(async () => undefined);
    const hooks: CheckpointHooks = { checkpoint: async () => ({ checkpointId: "cp-1" }), forget };
    const { broker, advance } = setup({ SANDBOX_PAUSED_TTL_SEC: "3600" }, { checkpoints: hooks });
    await broker.ensure(req("u1", "s1"));
    advance(601_000);
    await broker.reapIdle();
    forget.mockClear();

    advance(3_600_000);
    await broker.reapIdle();

    expect(forget).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", sessionId: "s1" }));
  });

  it("touch pushes the idle deadline out", async () => {
    const { broker, advance } = setup({}, {}, new FakeSandboxProvider("docker", false));
    await broker.ensure(req("u1", "s1"));
    advance(500_000);
    await broker.touch("s1");
    advance(200_000);
    expect((await broker.reapIdle()).released).toEqual([]);
  });

  it("only reclaims old AGS orphans explicitly owned by this control plane", async () => {
    const provider = new FakeSandboxProvider("ags");
    const store = new MemorySandboxStore("pre3");
    const { broker, advance } = setup({}, { store }, provider);
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    const ref = (await store.get(sandboxId))!.providerRef!;
    const own = { controlPlane: "pre3", running: true, createdAt: "2026-12-01T00:00:00.000Z" };
    provider.list = async () => [
      { ...own, providerRef: "orphan", sandboxId: "sbx_orphan" },
      { ...own, controlPlane: "prod", providerRef: "other", sandboxId: "sbx_other" },
      { ...own, controlPlane: "pre", providerRef: "paused", sandboxId: "sbx_paused", running: false },
      { ...own, createdAt: "invalid", providerRef: "invalid", sandboxId: "sbx_unknown" },
      { ...own, providerRef: ref, sandboxId: "sbx_mismatched" },
      { running: true, providerRef: "legacy", sandboxId: "sbx_legacy" },
    ];
    expect((await broker.reconcile()).orphansDestroyed).toEqual([]);
    advance(20_000);
    expect((await broker.reconcile()).orphansDestroyed).toEqual(["orphan"]);
    expect(provider.destroyed).toEqual(["orphan"]);
    expect((await store.get(sandboxId))?.status).toBe("bound");
  });

  it("rechecks a newly reserved row before destroying a seemingly unbound AGS host", async () => {
    const provider = new FakeSandboxProvider("ags");
    const { broker, store } = setup({}, {}, provider);
    provider.list = async () => {
      const host = await broker.ensure(req("u1", "s1"));
      return [{ providerRef: (await store.get(host.sandboxId))!.providerRef!, sandboxId: host.sandboxId,
        controlPlane: store.controlPlane, createdAt: "2026-11-30T23:59:00.000Z", running: true }];
    };
    expect((await broker.reconcile()).orphansDestroyed).toEqual([]);
    expect(provider.destroyed).toEqual([]);
  });

  it("does not reap an AGS host bound during provider enumeration", async () => {
    const provider = new FakeSandboxProvider("ags");
    const { broker, store } = setup({}, {}, provider);
    const list = provider.list.bind(provider);
    provider.list = async () => {
      const earlier = await list();
      await broker.ensure(req("u1", "s1"));
      return earlier;
    };
    expect((await broker.reconcile()).markedFailed).toEqual([]);
    expect((await store.findLiveBySession("s1"))?.status).toBe("bound");
    expect(provider.destroyed).toEqual([]);
  });

  it("destroys orphan instances and frees slots whose instance vanished (P8)", async () => {
    const { broker, provider, store } = setup();
    const kept = await broker.ensure(req("u1", "s1"));
    const vanished = await broker.ensure(req("u1", "s2"));
    const vanishedRef = (await store.get(vanished.sandboxId))!.providerRef!;
    provider.instances.delete(vanishedRef);
    provider.instances.set("stray-1", { sandboxId: "sbx_unknown", running: true, input: provider.created[0] });

    const summary = await broker.reconcile();

    expect(summary.orphansDestroyed).toEqual(["stray-1"]);
    expect(summary.markedFailed).toEqual([vanished.sandboxId]);
    expect((await store.get(kept.sandboxId))!.status).toBe("bound");
    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ status: "bound" });
  });

  it("meters core-seconds from ready to release", async () => {
    const { broker, advance } = setup();
    await broker.ensure(req("u1", "s1"));
    advance(3_600_000);
    await broker.release({ sessionId: "s1", reason: "user" });

    await expect(broker.metering({ userId: "u1" })).resolves.toEqual([
      { userId: "u1", coreSeconds: 4 * 3600, coreHours: 4 },
    ]);
  });

  it("reports the watermark", async () => {
    const { broker } = setup({ SANDBOX_MAX_INSTANCES: "50" });
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u2", "s2"));
    await broker.markBusy("s2");
    await expect(broker.watermark()).resolves.toMatchObject({
      active: 2,
      byStatus: { bound: 1, busy: 1 },
      maxInstances: 50,
      maxPerUser: 2,
      breakerOpen: false,
    });
  });
});

describe("store and lock behaviour", () => {
  let store: MemorySandboxStore;
  beforeEach(() => {
    store = new MemorySandboxStore();
  });

  it("serialises work per user", async () => {
    const order: string[] = [];
    await Promise.all([
      store.withUserLock("u1", async () => {
        order.push("a:start");
        await new Promise((r) => setTimeout(r, 10));
        order.push("a:end");
      }),
      store.withUserLock("u1", async () => {
        order.push("b:start");
        order.push("b:end");
      }),
    ]);
    expect(order).toEqual(["a:start", "a:end", "b:start", "b:end"]);
  });
});

describe("SandboxBroker tools API", () => {
  function withExec(result: { stdout: Buffer; stderr?: string; exitCode?: number }) {
    const provider = new FakeSandboxProvider();
    provider.exec = vi.fn(async () => ({ stdout: result.stdout, stderr: result.stderr ?? "", exitCode: result.exitCode ?? 0 }));
    const ctx = setup({}, {}, provider);
    return { ...ctx, provider };
  }

  it("forwards exec to the provider for a live session", async () => {
    const { broker, provider } = withExec({ stdout: Buffer.from("ok") });
    await broker.ensure(req("u1", "s1"));
    await expect(broker.exec("s1", ["sh", "-c", "echo ok"])).resolves.toMatchObject({ exitCode: 0, stderr: "" });
    expect(provider.exec).toHaveBeenCalledWith("fake-1", ["sh", "-c", "echo ok"], { input: undefined, timeoutMs: undefined });
  });

  it("reads a file as base64 and writes one back", async () => {
    const { broker } = withExec({ stdout: Buffer.from(Buffer.from("hello").toString("base64")) });
    await broker.ensure(req("u1", "s1"));
    await expect(broker.readFile("s1", "/workspace/a.txt")).resolves.toEqual(Buffer.from("hello"));
    await expect(broker.writeFile("s1", "/workspace/b.txt", "world")).resolves.toBeUndefined();
  });

  it("splits a file too big for one argv entry into appended pieces", async () => {
    // envd passes the payload as one argv entry and Linux caps that at 128 KiB,
    // so a 200 KiB file has to arrive as several writes that rebuild it in order.
    const { broker, provider } = withExec({ stdout: Buffer.alloc(0) });
    await broker.ensure(req("u1", "s1"));
    const body = randomBytes(200 * 1024);
    await broker.writeFile("s1", "/workspace/big.bin", body);

    const calls = (provider.exec as unknown as { mock: { calls: Array<[string, string[], unknown]> } }).mock.calls;
    expect(calls.length).toBe(4);
    for (const [, command] of calls) {
      // The ceiling is on one argv entry, which is the encoded payload.
      expect(command.at(-1)!.length).toBeLessThan(128 * 1024);
    }
    expect(calls[0]![1][2]).toContain("> \"$1\"");
    for (const [, command] of calls.slice(1)) expect(command[2]).toContain(">> \"$1\"");
    const rebuilt = Buffer.concat(calls.map(([, command]) => Buffer.from(command.at(-1)!, "base64")));
    expect(rebuilt.equals(body)).toBe(true);
  });

  it("refuses a file past the write ceiling", async () => {
    const { broker } = withExec({ stdout: Buffer.alloc(0) });
    await broker.ensure(req("u1", "s1"));
    await expect(broker.writeFile("s1", "/workspace/huge.bin", Buffer.alloc(9 * 1024 * 1024))).rejects.toMatchObject({
      code: "sandbox_file_too_large",
    });
  });

  it("lists a directory and greps", async () => {
    const list = withExec({ stdout: Buffer.from("file\t3\ta.txt\ndir\t0\tsub\n") });
    await list.broker.ensure(req("u1", "s1"));
    await expect(list.broker.listDirectory("s1", "/workspace")).resolves.toEqual([
      { name: "a.txt", path: "/workspace/a.txt", type: "file", size: 3 },
      { name: "sub", path: "/workspace/sub", type: "dir", size: 0 },
    ]);

    const grep = withExec({ stdout: Buffer.from("a.txt:1:hello\n") });
    await grep.broker.ensure(req("u1", "s1"));
    await expect(grep.broker.grep("s1", "hello", "/workspace")).resolves.toBe("a.txt:1:hello\n");
  });

  it("rejects paths with .. and non-running sessions", async () => {
    const { broker } = withExec({ stdout: Buffer.alloc(0) });
    await broker.ensure(req("u1", "s1"));
    await expect(broker.readFile("s1", "/workspace/../etc/passwd")).rejects.toMatchObject({ code: "sandbox_bad_path" });
    await broker.release({ sessionId: "s1", reason: "user" });
    await expect(broker.exec("s1", ["true"])).rejects.toBeInstanceOf(SandboxNotFoundError);
  });
});

describe("SandboxBroker.hasUsableSandbox & reportUnreachable", () => {
  it("treats only running hosts as usable, and marks dead containers failed on verifyAlive/reportUnreachable", async () => {
    const { broker, provider, store } = setup();
    const ensured = await broker.ensure(req("u1", "s1"));

    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(true);
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: true })).resolves.toBe(true);

    // A sleeping host is not usable: opening the conversation must not wake it.
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: true })).resolves.toBe(false);
    await expect(broker.hostOf("s1")).resolves.toMatchObject({ status: "paused" });

    // Wake it back to bound, then kill the underlying container without telling the broker.
    await broker.wake("s1");
    await provider.destroy("fake-1");
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(true);
    await expect(broker.reportUnreachable("s1")).resolves.toBe(true);

    await expect(store.get(ensured.sandboxId)).resolves.toMatchObject({ status: "failed" });
    await expect(store.listByUser("u1")).resolves.toEqual([]);
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(false);
  });

  it("exposes stoppingState during provider.pause and provider.destroy", async () => {
    const provider = new FakeSandboxProvider();
    let seenPauseState: string | null = null;
    let seenDestroyState: string | null = null;
    const origPause = provider.pause!.bind(provider);
    const origDestroy = provider.destroy.bind(provider);

    const { broker } = setup({}, {}, provider);
    const pausedSbx = await broker.ensure(req("u1", "s-pause"));
    const destroyedSbx = await broker.ensure(req("u1", "s-destroy"));

    provider.pause = async (ref) => {
      seenPauseState = broker.stoppingState(pausedSbx.sandboxId);
      await origPause(ref);
    };
    provider.destroy = async (ref) => {
      seenDestroyState = broker.stoppingState(destroyedSbx.sandboxId);
      await origDestroy(ref);
    };

    expect(broker.stoppingState(pausedSbx.sandboxId)).toBeNull();
    await broker.pause({ sessionId: "s-pause", reason: "user" });
    expect(seenPauseState).toBe("paused");
    expect(broker.stoppingState(pausedSbx.sandboxId)).toBeNull();

    expect(broker.stoppingState(destroyedSbx.sandboxId)).toBeNull();
    await broker.release({ sessionId: "s-destroy", reason: "user" });
    expect(seenDestroyState).toBe("terminated");
    expect(broker.stoppingState(destroyedSbx.sandboxId)).toBeNull();
  });

  it("does not resurrect a creating sandbox when deleted mid-create even if provider finishes cleanly", async () => {
    const provider = new FakeSandboxProvider();
    let releaseCreate!: () => void;
    const createStarted = new Promise<void>((res) => {
      provider.create = vi.fn(async (input) => {
        provider.created.push(input);
        res();
        await new Promise<void>((done) => {
          releaseCreate = done;
        });
        const providerRef = "fake-late-1";
        provider.instances.set(providerRef, { sandboxId: input.sandboxId, running: true, input });
        return { providerRef, endpoint: `http://${providerRef}:4096` };
      });
    });
    const { broker, store } = setup({}, {}, provider);
    const ensuring = broker.ensure(req("u1", "s-close"));
    await createStarted;

    const released = await broker.release({ sessionId: "s-close", reason: "session_closed" });
    expect(released.status).toBe("terminated");

    releaseCreate();
    await expect(ensuring).rejects.toBeInstanceOf(SandboxNotFoundError);
    expect((await store.get(released.sandboxId))!).toMatchObject({
      status: "terminated",
      releaseReason: "session_closed",
    });
    expect(provider.destroyed).toContain("fake-late-1");
    expect(await store.listByUser("u1")).toEqual([]);
  });

  it("aborts quota_yield pause cleanly when the victim becomes busy during checkpoint/L1 export", async () => {
    let checkpointStartedResolve!: () => void;
    let resumeCheckpoint!: () => void;
    const checkpointStarted = new Promise<void>((res) => {
      checkpointStartedResolve = res;
    });
    const checkpointGateHold = new Promise<void>((res) => {
      resumeCheckpoint = res;
    });
    const provider = new FakeSandboxProvider();
    const pauseSpy = vi.spyOn(provider, "pause");
    const checkpoints: CheckpointHooks = {
      checkpoint: vi.fn(async () => {
        checkpointStartedResolve();
        await checkpointGateHold;
        return { checkpointId: "cp-race" };
      }),
    };
    const { broker, store, advance } = setup({}, { checkpoints }, provider);
    const s1 = await broker.ensure(req("u1", "s1"));
    advance(1_000);
    const s2 = await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s2");

    // s3 selects s1 as quota_yield victim while s1 is bound.
    const p3 = broker.ensure(req("u1", "s3"));
    await checkpointStarted;
    // Before checkpoint finishes, user sends a prompt on s1 -> markBusy("s1").
    await broker.markBusy("s1");
    resumeCheckpoint();

    await expect(p3).rejects.toBeInstanceOf(SandboxQuotaExceededError);
    expect(pauseSpy).not.toHaveBeenCalled();
    expect((await store.get(s1.sandboxId))!).toMatchObject({ status: "busy" });
    expect((await store.get(s2.sandboxId))!).toMatchObject({ status: "busy" });
  });

  it("marks statusDetail=releasing and reports hasUsableSandbox=false while provider.destroy is in flight", async () => {
    const provider = new FakeSandboxProvider();
    let seenDetail: string | null = null;
    let seenUsable: boolean | null = null;
    const origDestroy = provider.destroy.bind(provider);
    const changes: Array<{ userId: string | null; reason: string }> = [];
    const { broker, store } = setup(
      {},
      { onStateChange: (userId, reason) => changes.push({ userId, reason }) },
      provider,
    );
    const sbx = await broker.ensure(req("u1", "s-rel"));

    provider.destroy = async (ref) => {
      const row = await store.get(sbx.sandboxId);
      seenDetail = row?.statusDetail ?? null;
      seenUsable = await broker.hasUsableSandbox("s-rel");
      await origDestroy(ref);
    };

    await broker.release({ sessionId: "s-rel", reason: "user", force: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(seenDetail).toBe("releasing");
    expect(seenUsable).toBe(false);
    expect((await store.get(sbx.sandboxId))!).toMatchObject({ status: "terminated", statusDetail: null });
    expect(changes.map((c) => c.reason)).toEqual(expect.arrayContaining(["creating", "created", "releasing", "released"]));
  });

  it("skips destroying freshly created unmatched containers within reconcile's 15s grace window", async () => {
    const provider = new FakeSandboxProvider();
    const { broker, advance } = setup({}, {}, provider);
    const createdAt = "2026-12-01T00:00:00.000Z";
    const baseList = provider.list.bind(provider);
    provider.list = async () => [
      ...(await baseList()),
      { providerRef: "fresh-orphan", sandboxId: "sbx_other_replica", running: true, createdAt },
    ];

    // 5 seconds old -> protected by grace window.
    advance(5_000);
    const first = await broker.reconcile();
    expect(first.orphansDestroyed).toEqual([]);

    // 20 seconds old -> destroyed as orphan.
    advance(15_000);
    const second = await broker.reconcile();
    expect(second.orphansDestroyed).toEqual(["fresh-orphan"]);
  });
});

describe("shared sandbox state across broker replicas", () => {
  it.each(["pause", "release"] as const)("claims %s before provider IO and prevents a second shutdown", async (operation) => {
    const { broker, provider, store } = setup();
    const peer = setup({}, { store }, provider).broker;
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    const method = operation === "pause" ? "pause" : "destroy";
    const original = provider[method]!.bind(provider);
    const expected = operation === "pause" ? "pausing" : "releasing";
    const calls = vi.spyOn(provider, method).mockImplementation(async (ref) => {
      expect((await store.get(sandboxId))?.status).toBe(expected);
      expect(await peer.hasUsableSandbox("s1")).toBe(false);
      await expect(peer.ensure(req("u1", "s1"))).rejects.toMatchObject({ code: "sandbox_busy" });
      await expect(peer.release({ sandboxId, reason: "user" })).rejects.toMatchObject({ code: "sandbox_busy" });
      await expect(peer.pause({ sandboxId, reason: "user" })).rejects.toMatchObject({ code: "sandbox_busy" });
      await peer.reconcile();
      expect((await store.get(sandboxId))?.status).toBe(expected);
      await original(ref);
    });
    await broker[operation]({ sandboxId, reason: "user" });
    expect(calls).toHaveBeenCalledTimes(1);
    expect((await store.get(sandboxId))?.status).toBe(operation === "pause" ? "paused" : "terminated");
  });

  it("allows only one replica to reconcile at a time", async () => {
    const { broker, provider, store } = setup();
    const peer = setup({}, { store }, provider).broker;
    const original = provider.list.bind(provider);
    const list = vi.spyOn(provider, "list").mockImplementationOnce(async () => {
      expect(await peer.reconcile()).toEqual({ orphansDestroyed: [], markedFailed: [] });
      return original();
    });
    await broker.reconcile();
    expect(list).toHaveBeenCalledTimes(1);
  });
});

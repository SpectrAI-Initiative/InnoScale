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
    const victim = (await store.findLiveBySession("s1"))!.id;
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

    await expect(broker.ensure(req("u1", "s3"))).rejects.toMatchObject({
      httpStatus: 429,
      code: "sandbox_quota_exceeded",
      activeSessionIds: ["s1", "s2"],
    });
    expect((await store.get(victim))!.status).toBe("busy");
    expect(pause).not.toHaveBeenCalled();

    // Once that turn is over, the sandbox gives up its slot as before.
    await broker.markIdle("s1");
    await expect(broker.ensure(req("u1", "s3"))).resolves.toMatchObject({ reused: false });
    expect((await store.get(victim))!.status).toBe("paused");
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("does not pause for quota a sandbox whose turn starts while its checkpoint is being taken", async () => {
    const { broker, store, provider } = setup();
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    const victim = (await store.findLiveBySession("s1"))!.id;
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

    await expect(broker.ensure(req("u1", "s3"))).rejects.toMatchObject({ httpStatus: 429, code: "sandbox_quota_exceeded" });
    expect(pause).not.toHaveBeenCalled();
    expect((await store.get(victim))!.status).toBe("busy");
    expect(eventTypes(store)).toContain("quota_rejected");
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

  it("returns 503 when the platform-wide cap is reached", async () => {
    const { broker } = setup({ SANDBOX_MAX_INSTANCES: "2" });
    await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u2", "s2"));
    await expect(broker.ensure(req("u3", "s3"))).rejects.toBeInstanceOf(SandboxCapacityError);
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
    expect(onBeforeRelease).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }), "user");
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

  it("runs the idle hook when a turn finishes and does not let it block", async () => {
    const onIdle = vi.fn(async () => { throw new Error("cos down"); });
    const { broker } = setup({}, { onIdle });
    await broker.ensure(req("u1", "s1"));
    await broker.markBusy("s1");

    await broker.markIdle("s1");
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }));

    await broker.markIdle("s1");
    expect(onIdle).toHaveBeenCalledTimes(1);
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
  it("keeps live and paused sandboxes usable, and marks dead containers failed on verifyAlive/reportUnreachable", async () => {
    const { broker, provider, store } = setup();
    const ensured = await broker.ensure(req("u1", "s1"));

    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(true);
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: true })).resolves.toBe(true);

    // Paused sandboxes stay usable so Gateway runtimeFor can wake() them.
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: true })).resolves.toBe(true);

    // Wake it back to bound, then kill the underlying container without telling the broker.
    await broker.wake("s1");
    await provider.destroy("fake-1");
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(true);
    await expect(broker.reportUnreachable("s1")).resolves.toBe(true);

    await expect(store.get(ensured.sandboxId)).resolves.toMatchObject({ status: "failed" });
    await expect(store.listByUser("u1")).resolves.toEqual([]);
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(false);
  });
});

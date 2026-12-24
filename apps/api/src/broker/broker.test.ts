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
  SandboxPausedQuotaError,
  SandboxProviderError,
  SandboxQuotaExceededError,
  SandboxSnapshotQuotaError,
} from "./errors";
import { createSandboxCredentials, verifyRelayToken } from "./credentials";
import { FakeSandboxProvider } from "./providers/fake";
import { MemorySandboxStore } from "./store";
import type { CheckpointHooks, EnsureInput, LoadedCheckpoint } from "./types";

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

  it("U42: releases every live/paused sandbox of a deleted workspace and leaves other workspaces intact", async () => {
    const checkpoint = vi.fn().mockResolvedValue({ checkpointId: "cp-ws" });
    const { broker, store } = setup({}, { checkpoints: { checkpoint } });
    const ws1Active = await broker.ensure(req("u1", "s1", { workspaceId: "ws-drop" }));
    const ws1Paused = await broker.ensure(req("u1", "s2", { workspaceId: "ws-drop" }));
    await broker.pause({ sessionId: "s2", reason: "idle_ttl", force: true });
    const wsKeep = await broker.ensure(req("u1", "s3", { workspaceId: "ws-keep" }));

    expect(await broker.releaseAllForWorkspace("ws-drop")).toBe(2);
    expect((await store.get(ws1Active.sandboxId))!.status).toBe("terminated");
    expect((await store.get(ws1Active.sandboxId))!.releaseReason).toBe("session_closed");
    expect((await store.get(ws1Paused.sandboxId))!.status).toBe("terminated");
    expect((await store.get(wsKeep.sandboxId))!.status).toBe("bound");
    expect(await broker.releaseAllForWorkspace("ws-drop")).toBe(0);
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
    expect(hooks.checkpoint).toHaveBeenCalledWith(expect.objectContaining({ reason: "pre_reclaim" }));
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
      load: vi.fn(async () => ({ checkpointId: "cp-9", state, manifest: {} })),
      verify: vi.fn(async () => ({ ok: true, notes: [] })),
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
  it("treats paused sandboxes as not usable on read, wakes them explicitly, and marks dead containers failed", async () => {
    const { broker, provider, store } = setup();
    const ensured = await broker.ensure(req("u1", "s1"));

    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(true);
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: true })).resolves.toBe(true);

    // Paused sandboxes must NOT report usable on open/look so cold history is shown instead of waking.
    await broker.pause({ sessionId: "s1", reason: "idle_ttl" });
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(false);
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: true })).resolves.toBe(false);

    // Wake it back to bound explicitly, then kill the underlying container without telling the broker.
    await broker.wake("s1");
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(true);
    await provider.destroy("fake-1");
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(true);
    await expect(broker.reportUnreachable("s1")).resolves.toBe(true);

    await expect(store.get(ensured.sandboxId)).resolves.toMatchObject({ status: "failed" });
    await expect(store.listByUser("u1")).resolves.toEqual([]);
    await expect(broker.hasUsableSandbox("s1", { verifyAlive: false })).resolves.toBe(false);
  });
});

describe("U59 snapshot savings & quota preservation", () => {
  it("passes skipProviderSnapshot=true when releasing for session_closed and purges paused snapshots", async () => {
    const checkpoint = vi.fn(async () => ({ checkpointId: "cp_1" }));
    const purgeProviderState = vi.fn(async () => {});
    const checkpoints: CheckpointHooks = { checkpoint, purgeProviderState };
    const { broker } = setup({}, { checkpoints });

    await broker.ensure(req("u1", "s-live"));
    await broker.release({ sessionId: "s-live", reason: "session_closed" });
    expect(checkpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "pre_reclaim",
        skipProviderSnapshot: true,
      }),
    );

    await broker.ensure(req("u1", "s-paused"));
    await broker.pause({ sessionId: "s-paused", reason: "idle_ttl" });
    await broker.release({ sessionId: "s-paused", reason: "session_closed" });
    expect(purgeProviderState).toHaveBeenCalledWith({
      userId: "u1",
      workspaceId: "ws-u1",
      sessionId: "s-paused",
    });
  });

  it("preserves SandboxSnapshotQuotaError (sandbox_snapshot_quota_exceeded) through checkpointGate", async () => {
    const checkpoints: CheckpointHooks = {
      checkpoint: vi.fn(async () => {
        throw new SandboxSnapshotQuotaError();
      }),
    };
    const { broker } = setup({}, { checkpoints });
    await broker.ensure(req("u1", "s-quota"));

    const err = await broker.release({ sessionId: "s-quota", reason: "idle_ttl" }).catch((e) => e);
    expect(err).toBeInstanceOf(SandboxSnapshotQuotaError);
    expect(err).toMatchObject({ code: "sandbox_snapshot_quota_exceeded", httpStatus: 409 });
  });

  it("falls back pause() to terminated without double checkpointing when SandboxPausedQuotaError is thrown", async () => {
    const checkpoint = vi.fn(async () => ({ checkpointId: "cp_once" }));
    const provider = new FakeSandboxProvider();
    vi.spyOn(provider, "pause").mockRejectedValueOnce(new SandboxPausedQuotaError("paused quota full"));
    const destroySpy = vi.spyOn(provider, "destroy");
    const { broker, store } = setup({}, { checkpoints: { checkpoint } }, provider);

    const ensured = await broker.ensure(req("u1", "s-pause-full"));
    const recordBefore = await store.get(ensured.sandboxId);
    const result = await broker.pause({ sessionId: "s-pause-full", reason: "quota_yield" });

    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledWith(recordBefore?.providerRef);
    expect(result).toMatchObject({ status: "terminated" });
    await expect(store.get(ensured.sandboxId)).resolves.toMatchObject({
      status: "terminated",
      releaseReason: "quota_yield",
    });
  });

  it("reaps expired paused sandboxes after pausedTtlSec and keeps them when SANDBOX_PAUSED_TTL_SEC=0", async () => {
    const { broker, store, advance } = setup({ SANDBOX_PAUSED_TTL_SEC: "300" });
    const s1 = await broker.ensure(req("u1", "s-paused-exp"));
    await broker.pause({ sessionId: "s-paused-exp", reason: "idle_ttl" });

    advance(200_000);
    await broker.reapIdle();
    await expect(store.get(s1.sandboxId)).resolves.toMatchObject({ status: "paused" });

    advance(150_000);
    await broker.reapIdle();
    await expect(store.get(s1.sandboxId)).resolves.toMatchObject({ status: "terminated", releaseReason: "paused_ttl" });

    const unlimited = setup({ SANDBOX_PAUSED_TTL_SEC: "0" });
    const s2 = await unlimited.broker.ensure(req("u1", "s-paused-forever"));
    await unlimited.broker.pause({ sessionId: "s-paused-forever", reason: "idle_ttl" });
    unlimited.advance(10_000_000);
    await unlimited.broker.reapIdle();
    await expect(unlimited.store.get(s2.sandboxId)).resolves.toMatchObject({ status: "paused" });
  });
});

describe("P0 sandbox bug fixes (Bugs 2, 3, 5)", () => {
  it("Bug 3B: yieldQuotaSlots marks dead victims failed and forces reclaim on non-quota SandboxCheckpointError", async () => {
    const provider = new FakeSandboxProvider();
    const { broker, store, advance } = setup({}, {}, provider);

    const s1 = await broker.ensure(req("u1", "s-dead"));
    advance(1_000);
    const s2 = await broker.ensure(req("u1", "s-alive"));
    await broker.markBusy("s-alive");

    // Simulate s1 disappearing in AGS before a 3rd session opens.
    const r1 = (await store.get(s1.sandboxId))!;
    const isAliveSpy = vi.spyOn(provider, "isAlive").mockImplementation(async (ref) => ref !== r1.providerRef);

    const s3 = await broker.ensure(req("u1", "s-third"));
    expect(s3.status).toBe("bound");
    await expect(store.get(s1.sandboxId)).resolves.toMatchObject({ status: "failed" });
    expect(s2.sandboxId).toBeDefined();
    isAliveSpy.mockRestore();

    // Now simulate live idle victim whose checkpoint throws 502 SandboxCheckpointError (not snapshot quota).
    const provider2 = new FakeSandboxProvider();
    const checkpoint = vi.fn(async (target: { reason?: string }) => {
      void target;
      throw new SandboxCheckpointError("ags envd init failed: HTTP 502");
    });
    const b2 = setup({}, { checkpoints: { checkpoint } }, provider2);
    const a1 = await b2.broker.ensure(req("u2", "s-a1"));
    b2.advance(1_000);
    await b2.broker.ensure(req("u2", "s-a2"));
    await b2.broker.markBusy("s-a2");

    // Third session should still succeed because yieldQuotaSlots retries reclaim with force: true.
    const a3 = await b2.broker.ensure(req("u2", "s-a3"));
    expect(a3.status).toBe("bound");
    expect(["paused", "terminated"]).toContain((await b2.store.get(a1.sandboxId))?.status);
  });

  it("Bug 3B: does not force-discard victim when SandboxSnapshotQuotaError is thrown during yield", async () => {
    const provider = new FakeSandboxProvider();
    const checkpoint = vi.fn(async () => {
      throw new SandboxSnapshotQuotaError("snapshot quota exceeded");
    });
    const { broker, store, advance } = setup({}, { checkpoints: { checkpoint } }, provider);

    const s1 = await broker.ensure(req("u1", "s1"));
    advance(1_000);
    await broker.ensure(req("u1", "s2"));

    await expect(broker.ensure(req("u1", "s3"))).rejects.toBeInstanceOf(SandboxSnapshotQuotaError);
    // Victim s1 must still be intact rather than force-discarded without a snapshot.
    await expect(store.get(s1.sandboxId)).resolves.toMatchObject({ status: "bound" });
  });

  it("Bug 2: AGS starts cleanly without degraded banner on COS-only checkpoint or missing snapshot", async () => {
    const provider = new FakeSandboxProvider();
    // Simulate AGS provider characteristics while reusing FakeSandboxProvider harness.
    Object.defineProperty(provider, "name", { value: "ags" });
    const createSpy = vi.spyOn(provider, "create");

    const load = vi.fn<() => Promise<LoadedCheckpoint | null>>(async () => ({
      checkpointId: "cp_cos_only",
      state: Buffer.from("tarball"),
      manifest: {},
      providerState: null,
    }));
    const { broker } = setup({}, { checkpoints: { checkpoint: vi.fn(async () => ({ checkpointId: "cp" })), load } }, provider);

    const res = await broker.ensure(req("u1", "s-ags-cos"));
    expect(res.runtimeStatus).toBe("fresh");
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0][0].initialState).toBeUndefined();

    // When a snapshot providerState is referenced but AGS reports it missing, still fall back cleanly to fresh.
    load.mockResolvedValueOnce({
      checkpointId: "cp_missing_snap",
      state: Buffer.from("tarball"),
      manifest: {},
      providerState: { kind: "ags-snapshot", snapshotId: "snap-gone" },
    });
    createSpy.mockRejectedValueOnce(new Error("ResourceNotFound.Snapshot: gone"));

    const res2 = await broker.ensure(req("u1", "s-ags-missing"));
    expect(res2.runtimeStatus).toBe("fresh");
  });

  it("Bug 5: reapIdle honors SANDBOX_BUSY_IDLE_TIMEOUT_SEC for silent busy sandboxes while keeping active heartbeats", async () => {
    const { broker, store, advance } = setup({
      SANDBOX_IDLE_TTL_SEC: "600",
      SANDBOX_BUSY_IDLE_TIMEOUT_SEC: "120",
    });

    const first = await broker.ensure(req("u1", "s-busy-ttl"));
    await broker.markBusy("s-busy-ttl");

    advance(60_000);
    await broker.touch("s-busy-ttl");
    advance(80_000); // 80s since heartbeat < 120s busyIdleTimeoutSec
    await broker.reapIdle();
    await expect(store.get(first.sandboxId)).resolves.toMatchObject({ status: "busy" });

    advance(50_000); // 130s since last heartbeat >= 120s
    await broker.reapIdle();
    await expect(store.get(first.sandboxId)).resolves.toMatchObject({ status: "paused" });
  });
});

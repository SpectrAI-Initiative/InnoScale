import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxBroker } from "./broker";
import { readBrokerConfig } from "./config";
import { startBrokerMaintenance } from "./maintenance";
import { FakeSandboxProvider } from "./providers/fake";
import { MemorySandboxStore } from "./store";
import type { CheckpointHooks } from "./types";

function setup(env: Record<string, string> = {}, checkpoints?: CheckpointHooks) {
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  const store = new MemorySandboxStore();
  const provider = new FakeSandboxProvider("docker", false);
  const broker = new SandboxBroker({
    config: readBrokerConfig({
      SANDBOX_MODE: "remote",
      SANDBOX_PROVIDER: "docker",
      SANDBOX_DOCKER_ALLOWED: "true",
      SANDBOX_RUNTIME_IMAGE: "innoscale-opencode-runtime:t",
      SANDBOX_IDLE_TTL_SEC: "600",
      ...env,
    }),
    store,
    provider,
    checkpoints,
    now: () => new Date(clock),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return { broker, store, provider, advance: (ms: number) => (clock += ms) };
}

const req = (u: string, s: string) => ({ userId: u, sessionId: s, workspaceId: "w", workspacePath: "/research/w" });

describe("periodic checkpoints", () => {
  it("checkpoints idle sandboxes once per interval and skips busy ones", async () => {
    let n = 0;
    const checkpoint = vi.fn(async () => ({ checkpointId: `cp-${++n}` }));
    const { broker, store, advance } = setup({ SANDBOX_CHECKPOINT_INTERVAL_SEC: "300" }, { checkpoint });
    const idle = await broker.ensure(req("u1", "s1"));
    await broker.ensure(req("u1", "s2"));
    await broker.markBusy("s2");

    expect((await broker.periodicCheckpoints()).checkpointed).toEqual([]);
    advance(301_000);
    expect((await broker.periodicCheckpoints()).checkpointed).toEqual([idle.sandboxId]);
    expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({ reason: "periodic" }));
    expect((await store.get(idle.sandboxId))!).toMatchObject({ lastCheckpointId: "cp-1" });

    // Not again until another interval has passed.
    advance(100_000);
    expect((await broker.periodicCheckpoints()).checkpointed).toEqual([]);
  });

  it("is off when the interval is 0", async () => {
    const checkpoint = vi.fn(async () => ({ checkpointId: "x" }));
    const { broker, advance } = setup({}, { checkpoint });
    await broker.ensure(req("u1", "s1"));
    advance(10 * 3_600_000);
    await broker.periodicCheckpoints();
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it("records a failure and keeps the sandbox", async () => {
    const { broker, store, advance } = setup({ SANDBOX_CHECKPOINT_INTERVAL_SEC: "60" }, {
      checkpoint: async () => {
        throw new Error("cos unavailable");
      },
    });
    const { sandboxId } = await broker.ensure(req("u1", "s1"));
    advance(61_000);
    expect((await broker.periodicCheckpoints()).failed).toEqual([sandboxId]);
    expect((await store.get(sandboxId))!.status).toBe("bound");
    expect(store.events.map((e) => e.type)).toContain("checkpoint_failed");
  });
});

describe("runMaintenance", () => {
  it("trims provider snapshots before the rest of the pass", async () => {
    const { broker, provider } = setup();
    const reclaimSnapshots = vi.fn(async () => {});
    Object.assign(provider, { reclaimSnapshots });
    await expect(broker.runMaintenance()).resolves.toMatchObject({ ran: true });
    expect(reclaimSnapshots).toHaveBeenCalledOnce();
  });

  it("reclaims idle sandboxes and records a maintenance event", async () => {
    const { broker, store, advance } = setup();
    await broker.ensure(req("u1", "s1"));
    advance(601_000);
    const result = await broker.runMaintenance({ reconcile: true });
    expect(result).toMatchObject({ ran: true, reap: { released: [expect.any(String)] }, reconcile: { orphansDestroyed: [] } });
    expect(store.events.at(-1)).toMatchObject({ type: "maintenance", detail: { reclaimed: 1 } });
  });

  it("lets only one pass run at a time across instances sharing a store", async () => {
    const { broker, store } = setup();
    const other = new SandboxBroker({
      config: readBrokerConfig({ SANDBOX_MODE: "remote", SANDBOX_PROVIDER: "docker", SANDBOX_DOCKER_ALLOWED: "true", SANDBOX_RUNTIME_IMAGE: "x" }),
      store,
      provider: new FakeSandboxProvider(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowPass = store.tryGlobalLock("maintenance", () => gate);

    await expect(broker.runMaintenance()).resolves.toEqual({ ran: false });
    await expect(other.runMaintenance()).resolves.toEqual({ ran: false });
    release();
    await slowPass;
    await expect(broker.runMaintenance()).resolves.toMatchObject({ ran: true });
  });
});

describe("startBrokerMaintenance", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs a pass at start and then on the interval, reconciling every Nth pass", async () => {
    vi.useFakeTimers();
    const broker = { runMaintenance: vi.fn(async () => ({ ran: true }) as never) } as unknown as SandboxBroker;
    const handle = startBrokerMaintenance(broker, { intervalSec: 60, reconcileEvery: 3 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000 * 3);
    await handle.stop();

    const calls = (broker.runMaintenance as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(calls).toEqual([{ reconcile: true }, { reconcile: false }, { reconcile: false }, { reconcile: true }]);
  });

  it("does not overlap a slow pass and reports errors", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const onError = vi.fn();
    const runMaintenance = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => (finish = () => r({ ran: true }))))
      .mockRejectedValueOnce(new Error("boom"));
    const handle = startBrokerMaintenance({ runMaintenance } as unknown as SandboxBroker, { intervalSec: 10, onError });

    await vi.advanceTimersByTimeAsync(35_000); // three ticks while the first pass hangs
    expect(runMaintenance).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }));
    await handle.stop();
  });
});

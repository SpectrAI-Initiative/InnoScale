import { afterAll, beforeAll, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { SETUP_TIMEOUT_MS, describeMysql, setUpTestDatabase } from "../../../../src/lib/db/test-mysql";
import { SandboxBroker } from "./broker";
import { readBrokerConfig } from "./config";
import { SandboxQuotaExceededError } from "./errors";
import { MysqlSandboxStore, userLockName } from "./mysql-store";
import { FakeSandboxProvider } from "./providers/fake";

const env = {
  SANDBOX_MODE: "remote",
  SANDBOX_PROVIDER: "docker",
  SANDBOX_DOCKER_ALLOWED: "true",
  SANDBOX_RUNTIME_IMAGE: "innoscale-opencode-runtime:v-test",
};
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describeMysql("MysqlSandboxStore (MySQL)", () => {
  const pools: mysql.Pool[] = [];

  beforeAll(async () => {
    // The migration runner reads ./drizzle from the working directory, as the app does.
    process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.."));
    await setUpTestDatabase("sandbox_broker");
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    const { closeDb } = await import("../../../../src/lib/db/index");
    await closeDb();
  });

  /** A separate pool per broker, like separate app processes. */
  function newBroker(provider = new FakeSandboxProvider(), now?: () => Date) {
    const pool = mysql.createPool({ uri: process.env.DATABASE_URL!, connectionLimit: 4 });
    pools.push(pool);
    const store = new MysqlSandboxStore(pool);
    return { broker: new SandboxBroker({ config: readBrokerConfig(env), store, provider, logger: quiet, now }), store, provider };
  }

  const req = (userId: string, sessionId: string) => ({
    userId,
    sessionId,
    workspaceId: "w1",
    workspacePath: "/research/w1",
  });

  it("creates both tables with the expected columns", async () => {
    const pool = mysql.createPool({ uri: process.env.DATABASE_URL!, connectionLimit: 1 });
    pools.push(pool);
    const [rows] = await pool.query<mysql.RowDataPacket[]>(
      "select table_name as t from information_schema.tables where table_schema = database() and table_name like 'sandbox_%' order by 1",
    );
    expect(rows.map((r) => r.t)).toEqual(["sandbox_events", "sandbox_instances", "sandbox_queue"]);
  });

  it("keeps lock names inside MySQL's 64-character limit", () => {
    expect(userLockName("u".repeat(191)).length).toBeLessThanOrEqual(64);
  });

  it("round-trips a sandbox record through ensure / release", async () => {
    const { broker, store } = newBroker();
    const result = await broker.ensure(req("rt-user", "rt-s1"));
    const record = await store.get(result.sandboxId);
    expect(record).toMatchObject({
      userId: "rt-user",
      sessionId: "rt-s1",
      status: "bound",
      cpu: 4,
      memoryMiB: 8192,
      diskGiB: 10,
      runtimePin: "v-test",
    });

    await broker.release({ sessionId: "rt-s1", reason: "user" });
    expect((await store.get(result.sandboxId))!).toMatchObject({ status: "terminated", releaseReason: "user" });
    const events = await store.listEvents({ userId: "rt-user" });
    expect(events.map((e) => e.type)).toEqual(["create_requested", "created", "checkpoint_skipped", "released"]);
    expect(events[0].detail).toMatchObject({ tier: "general" });
  });

  it("holds the per-user cap across two app instances racing on the same database", async () => {
    // A bound host is eligible for automatic yield. Keep both accepted
    // creates in flight until all contenders have attempted allocation,
    // even when the database takes longer than a fixed delay.
    const cloud = new FakeSandboxProvider();
    const a = newBroker(cloud);
    const b = newBroker(cloud);
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const create = cloud.create.bind(cloud);
    let decisions = 0;
    cloud.create = async (input, signal) => {
      decisions++;
      await gate;
      return create(input, signal);
    };
    const pending = Promise.allSettled([a, b, a, b].map(async ({ broker }, i) => {
      try {
        return await broker.ensure(req("race-user", "r" + (i + 1)));
      } catch (error) {
        decisions++;
        throw error;
      }
    }));
    try {
      await vi.waitFor(() => expect(decisions).toBe(4), { timeout: 5000 });
      expect(await a.store.countByStatus(["creating"], "race-user")).toBe(2);
    } finally {
      unblock();
    }
    const results = await pending;

    const ok = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(2);
    expect(rejected).toHaveLength(2);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(SandboxQuotaExceededError);
    expect(await a.store.countByStatus(["creating", "bound", "busy"], "race-user")).toBe(2);
  });

  it("does not create a second sandbox when two instances ensure the same session", async () => {
    // Both app instances talk to the same cloud, so they share one provider.
    const cloud = new FakeSandboxProvider();
    cloud.createDelayMs = 50;
    const a = newBroker(cloud);
    const b = newBroker(cloud);

    const [x, y] = await Promise.all([
      a.broker.ensure(req("same-user", "same-s")),
      b.broker.ensure(req("same-user", "same-s")),
    ]);
    expect(x.sandboxId).toBe(y.sandboxId);
    expect(cloud.created).toHaveLength(1);
  });

  it("lets one maintenance pass hold the global lock across instances", async () => {
    const a = newBroker();
    const b = newBroker();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = a.store.tryGlobalLock("maintenance", () => gate);
    await new Promise((r) => setTimeout(r, 50));
    await expect(b.broker.runMaintenance()).resolves.toEqual({ ran: false });
    release();
    await expect(held).resolves.toMatchObject({ ran: true });
    await expect(b.broker.runMaintenance()).resolves.toMatchObject({ ran: true });
  });

  it("filters metering by user and period", async () => {
    let clock = Date.parse("2026-12-01T00:00:00.000Z");
    const { broker, store } = newBroker(new FakeSandboxProvider(), () => new Date(clock));
    await broker.ensure(req("meter-user", "m1"));
    clock += 30 * 60 * 1000;
    await broker.release({ sessionId: "m1", reason: "user" });
    const rows = await broker.metering({ userId: "meter-user", since: "2000-01-01T00:00:00.000Z" });
    expect(rows).toEqual([{ userId: "meter-user", coreSeconds: 4 * 1800, coreHours: 2 }]);
    expect(await store.listEvents({ userId: "meter-user", until: "2000-01-01T00:00:00.000Z" })).toEqual([]);
  });

  it("keeps live sandboxes for the same session isolated across control planes", async () => {
    const pool = mysql.createPool({ uri: process.env.DATABASE_URL!, connectionLimit: 4 });
    pools.push(pool);
    const prodStore = new MysqlSandboxStore(pool, "prod");
    const preStore = new MysqlSandboxStore(pool, "pre");
    const provider = new FakeSandboxProvider();
    const prod = new SandboxBroker({
      config: readBrokerConfig(env),
      store: prodStore,
      provider,
      logger: quiet,
    });
    const pre = new SandboxBroker({
      config: readBrokerConfig(env),
      store: preStore,
      provider,
      logger: quiet,
    });

    const prodResult = await prod.ensure(req("plane-user", "plane-s1"));
    const preResult = await pre.ensure(req("plane-user", "plane-s1"));
    expect(prodResult.sandboxId).not.toBe(preResult.sandboxId);
    expect(await prodStore.findLiveBySession("plane-s1")).toMatchObject({
      id: prodResult.sandboxId,
      controlPlane: "prod",
    });
    expect(await preStore.findLiveBySession("plane-s1")).toMatchObject({
      id: preResult.sandboxId,
      controlPlane: "pre",
    });
    expect(await prodStore.get(preResult.sandboxId)).toBeNull();
  });
});

import { describe, expect, it, vi } from "vitest";
import { readBrokerConfig } from "../config";
import { SandboxConfigError, SandboxProviderError } from "../errors";
import { createCheckpoints, createProvider } from "../index";
import { GENERAL_TIER } from "../tiers";
import type { ProviderCreateInput } from "../types";
import { AgsSandboxProvider, buildAgsToolSpec, type AgsProviderConfig } from "./ags";
import { TencentApiError, tc3Authorization } from "./tencent-api";

const config: AgsProviderConfig = {
  region: "ap-shanghai",
  toolName: "innoscale-runtime-daily",
  controlPlane: "daily",
  domain: "ap-shanghai.tencentags.com",
  instanceTimeout: "24h",
  workspaceMount: "workspace",
  pathMap: [{ from: "/research", to: "/workspaces" }],
  workspaceStorage: { cfs: { fileSystemId: "cfs-1", path: "/workspaces" } },
};

const input = (extra: Partial<ProviderCreateInput> = {}): ProviderCreateInput => ({
  sandboxId: "sbx_abc",
  userId: "u1",
  sessionId: "s1",
  workspaceId: "w1",
  workspacePath: "/research/u1/proj",
  tier: GENERAL_TIER,
  runtime: { pinId: "v2", image: "innoscale-opencode-runtime:v2", port: 4096, healthPath: "/health" },
  env: { INNOSCALE_RELAY_TOKEN: "t" },
  ...extra,
});

/** Scripted AGS control plane. */
function fakeAgs(opts: { statuses?: string[]; instances?: unknown[]; startError?: TencentApiError } = {}) {
  const statuses = [...(opts.statuses ?? ["STARTING", "RUNNING"])];
  let tokenCount = 0;
  const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
    switch (action) {
      case "StartSandboxInstance":
        if (opts.startError) throw opts.startError;
        return { Instance: { InstanceId: "ins-1", Status: "STARTING" } };
      case "DescribeSandboxInstanceList":
        if (params.InstanceIds) return { InstanceSet: [{ InstanceId: "ins-1", Status: statuses.length > 1 ? statuses.shift() : statuses[0] }] };
        return { InstanceSet: opts.instances ?? [] };
      case "AcquireSandboxInstanceToken":
        tokenCount += 1;
        return { Token: `token-${tokenCount}`, TrafficToken: `traffic-${tokenCount}`, ExpiresAt: "2026-12-01T01:00:00Z" };
      default:
        return {};
    }
  });
  return { call };
}

describe("AgsSandboxProvider", () => {
  it("starts an instance from the tool with the general spec, workspace SubPath and sandbox metadata", async () => {
    const { call } = fakeAgs();
    const probe = vi.fn(async () => true);
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe, healthIntervalMs: 1, now: () => Date.parse("2026-12-01T00:00:00Z") });

    const instance = await provider.create(input());

    expect(instance).toEqual({ providerRef: "ins-1", endpoint: "https://4096-ins-1.ap-shanghai.tencentags.com" });
    const start = call.mock.calls.find((c) => c[0] === "StartSandboxInstance")![1] as Record<string, never> & {
      Metadata: unknown[];
      CustomConfiguration: { Env: unknown[] };
    };
    expect(start).toMatchObject({
      ToolName: "innoscale-runtime-daily",
      Timeout: "24h",
      ClientToken: "sbx_abc",
      AuthMode: "TOKEN",
      MountOptions: [{ Name: "workspace", SubPath: "workspaces/u1/proj" }],
      CustomConfiguration: { Resources: { CPU: "4", Memory: "8Gi", Storage: "10Gi" } },
    });
    expect(start.Metadata).toContainEqual({ Name: "innoscale-sandbox-v2", Value: "sbx_abc" });
    expect(start.Metadata).not.toContainEqual(expect.objectContaining({ Name: "innoscale-sandbox-id" }));
    expect(start.Metadata).toContainEqual({ Name: "innoscale-created-ms", Value: String(Date.parse("2026-12-01T00:00:00Z")) });
    expect(start.CustomConfiguration.Env).toContainEqual({ Name: "INNOSCALE_RELAY_TOKEN", Value: "t" });
    // Health checked with the instance Token, only after the instance was RUNNING.
    // TrafficToken is refused on a VPC tool's runtime port (401 AUTHENTICATION_FAILED).
    expect(probe).toHaveBeenCalledWith("https://4096-ins-1.ap-shanghai.tencentags.com/health", { "X-Access-Token": "token-1" }, undefined);
  });

  it("uses the Token (not TrafficToken) on envd port 49983 too", async () => {
    const { call } = fakeAgs();
    const probe = vi.fn(async () => true);
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe, healthIntervalMs: 1 });
    await provider.create(input({ runtime: { pinId: "v2", image: "img", port: 49983, healthPath: "/health" } }));
    expect(probe).toHaveBeenCalledWith(
      "https://49983-ins-1.ap-shanghai.tencentags.com/health",
      { "X-Access-Token": "token-1" },
      undefined,
    );
  });

  it("runs a command through envd's Connect RPC and parses stdout/exit code", async () => {
    const { call } = fakeAgs({ statuses: ["RUNNING"] });
    const frame = (payload: unknown) => {
      const body = Buffer.from(JSON.stringify(payload));
      const header = Buffer.alloc(5);
      header.writeUInt8(0, 0);
      header.writeUInt32BE(body.length, 1);
      return Buffer.concat([header, body]);
    };
    const stdout = Buffer.from("hello\n");
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(frame({ event: { data: { stdout: stdout.toString("base64") } } }));
        controller.enqueue(frame({ event: { end: { exitCode: 0 } } }));
        controller.close();
      },
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/init")) return new Response(null, { status: 204 });
      return new Response(responseBody, { status: 200 });
    }) as unknown as typeof fetch;
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      fetchImpl,
      now: () => Date.parse("2026-12-01T00:00:00Z"),
    });
    const result = await provider.exec("ins-1", ["sh", "-c", "echo hello"], { timeoutMs: 5_000 });
    expect(result).toEqual({ stdout, stderr: "", exitCode: 0 });
  });

  it("starts from an AGS snapshot with fresh per-session env", async () => {
    const { call } = fakeAgs();
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      probe: async () => true,
      healthIntervalMs: 1,
    });
    const instance = await provider.create(
      input({
        restoreState: { kind: "ags-snapshot", snapshotId: "snapshot-123" },
        env: { INNOSCALE_RELAY_API_KEY: "fresh-token", INNOSCALE_SANDBOX_ID: "sbx_abc" },
      }),
    );
    expect(instance.endpoint).toBe("https://4096-ins-1.ap-shanghai.tencentags.com");
    const start = call.mock.calls.find((c) => c[0] === "StartSandboxInstance")![1] as Record<string, unknown>;
    expect(start).toMatchObject({
      SnapshotId: "snapshot-123",
      ClientToken: "sbx_abc-r",
      MountOptions: [{ Name: "workspace", SubPath: "workspaces/u1/proj" }],
      StorageMounts: [{ Name: "workspace", MountPath: "/workspace" }],
    });
    expect(start).not.toHaveProperty("ToolName");
    expect(start.Metadata).toContainEqual({ Name: "innoscale-sandbox-v2", Value: "sbx_abc" });
    expect(start.Metadata).toContainEqual(expect.objectContaining({ Name: "innoscale-control-plane" }));
    expect(start.Metadata).not.toContainEqual(expect.objectContaining({ Name: "innoscale-sandbox-id" }));
    expect(start.CustomConfiguration).toMatchObject({
      Env: [
        { Name: "INNOSCALE_SANDBOX_ID", Value: "sbx_abc" },
        { Name: "INNOSCALE_RELAY_API_KEY", Value: "fresh-token" },
      ],
    });
  });

  it("caches access tokens, refreshes them before expiry, and honors forceRefresh", async () => {
    const { call } = fakeAgs({ statuses: ["RUNNING"] });
    let now = Date.parse("2026-12-01T00:00:00Z");
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true, now: () => now });

    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "token-1" });
    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "token-1" });
    expect(await provider.accessHeaders("ins-1", { forceRefresh: true })).toEqual({ "X-Access-Token": "token-2" });
    now = Date.parse("2026-12-01T00:56:00Z"); // within 5 min of expiry
    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "token-3" });
  });

  it("falls back to TrafficToken only when AGS returns no Token", async () => {
    const call = vi.fn(async (action: string) =>
      action === "AcquireSandboxInstanceToken" ? { TrafficToken: "traffic-only", ExpiresAt: "2026-12-01T01:00:00Z" } : {},
    );
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true });
    expect(await provider.accessHeaders("ins-9")).toEqual({ "X-Access-Token": "traffic-only" });
  });

  it("deletes the oldest innoscale snapshots before creating one when the account is at the cap", async () => {
    const now = Date.parse("2026-12-18T00:00:00Z");
    const snapshots = Array.from({ length: 10 }, (_, index) => ({
      SnapshotId: `snap-${index}`,
      SnapshotName: `innoscale-ins-old-${index}`,
      Status: "ACTIVE",
      CreateTime: new Date(now - (10 - index) * 60_000).toISOString(),
    }));
    const deleted: string[] = [];
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === "DescribeSandboxSnapshotList") {
        if (params.SnapshotIds) return { SnapshotSet: [{ SnapshotId: "snap-new", Status: "ACTIVE" }] };
        const live = snapshots.filter((snapshot) => snapshot.Status !== "DELETING");
        return { SnapshotSet: live, TotalCount: live.length };
      }
      if (action === "DeleteSandboxSnapshot") {
        const id = String(params.SnapshotId);
        deleted.push(id);
        const found = snapshots.find((snapshot) => snapshot.SnapshotId === id);
        if (found) found.Status = "DELETING";
        return {};
      }
      if (action === "CreateSandboxSnapshot") return { Snapshot: { SnapshotId: "snap-new", Status: "ACTIVE" } };
      return {};
    });
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      now: () => now,
    });

    await expect(provider.snapshotState("ins-new")).resolves.toEqual({ kind: "ags-snapshot", snapshotId: "snap-new" });
    // 10 - 2 headroom. Oldest first, and Create runs only after those deletes.
    expect(deleted).toEqual(["snap-0", "snap-1"]);
    const actions = call.mock.calls.map((entry) => entry[0]);
    expect(actions.indexOf("CreateSandboxSnapshot")).toBeGreaterThan(actions.lastIndexOf("DeleteSandboxSnapshot"));
  });

  it("drops this instance's own snapshot first, even when it is the newest", async () => {
    const now = Date.parse("2026-12-18T00:00:00Z");
    const snapshots = [
      ...Array.from({ length: 9 }, (_, index) => ({
        SnapshotId: `snap-${index}`,
        SnapshotName: `innoscale-ins-old-${index}`,
        Status: "ACTIVE",
        CreateTime: new Date(now - (20 - index) * 60_000).toISOString(),
      })),
      {
        SnapshotId: "snap-own",
        SnapshotName: `innoscale-ins-live-${now}`,
        Status: "ACTIVE",
        CreateTime: new Date(now - 1000).toISOString(),
      },
    ];
    const deleted: string[] = [];
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === "DescribeSandboxSnapshotList") {
        if (params.SnapshotIds) return { SnapshotSet: [{ SnapshotId: "snap-new", Status: "ACTIVE" }] };
        const live = snapshots.filter((snapshot) => snapshot.Status !== "DELETING");
        return { SnapshotSet: live, TotalCount: live.length };
      }
      if (action === "DeleteSandboxSnapshot") {
        deleted.push(String(params.SnapshotId));
        const found = snapshots.find((snapshot) => snapshot.SnapshotId === params.SnapshotId);
        if (found) found.Status = "DELETING";
        return {};
      }
      if (action === "CreateSandboxSnapshot") return { Snapshot: { SnapshotId: "snap-new", Status: "ACTIVE" } };
      return {};
    });
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      now: () => now,
    });

    await provider.snapshotState("ins-live");
    expect(deleted.slice(0, 2)).toEqual(["snap-own", "snap-0"]);
  });

  it("deletes every pre-fix InnoScale snapshot and then trims newer ones to the cap", async () => {
    const stock = Date.parse("2026-12-18T15:00:00.000Z");
    const fresh = Date.parse("2026-12-18T16:30:00.000Z");
    const snapshots = [
      { SnapshotId: "old-1", SnapshotName: "innoscale-ins-a-1", Status: "ACTIVE", CreateTime: new Date(stock).toISOString() },
      { SnapshotId: "old-2", SnapshotName: "innoscale-ins-b-2", Status: "ACTIVE", CreateTime: new Date(stock + 1000).toISOString() },
      ...Array.from({ length: 10 }, (_, index) => ({
        SnapshotId: `new-${index}`,
        SnapshotName: `innoscale-ins-new-${index}`,
        Status: "ACTIVE",
        CreateTime: new Date(fresh + index * 1000).toISOString(),
      })),
      { SnapshotId: "foreign-1", SnapshotName: "other-product-1", Status: "ACTIVE", CreateTime: new Date(stock).toISOString() },
    ];
    const deleted: string[] = [];
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === "DescribeSandboxSnapshotList") {
        const live = snapshots.filter((snapshot) => snapshot.Status !== "DELETING");
        return { SnapshotSet: live, TotalCount: live.length };
      }
      if (action === "DeleteSandboxSnapshot") {
        deleted.push(String(params.SnapshotId));
        const found = snapshots.find((snapshot) => snapshot.SnapshotId === params.SnapshotId);
        if (found) found.Status = "DELETING";
        return {};
      }
      return {};
    });
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      now: () => fresh + 120_000,
    });

    await provider.reclaimSnapshots();
    expect(deleted.slice(0, 2)).toEqual(["old-1", "old-2"]);
    expect(deleted).not.toContain("foreign-1");
    expect(deleted).toEqual(["old-1", "old-2", "new-0", "new-1", "new-2"]);
    expect(snapshots.filter((snapshot) => snapshot.Status === "ACTIVE").map((snapshot) => snapshot.SnapshotId)).toEqual([
      "new-3", "new-4", "new-5", "new-6", "new-7", "new-8", "new-9", "foreign-1",
    ]);
  });

  it("does not read the day's snapshots as stock while the clock is still behind the cutoff", async () => {
    const cutoff = Date.parse("2026-12-18T16:00:00.000Z");
    const snapshots = Array.from({ length: 4 }, (_, index) => ({
      SnapshotId: `same-day-${index}`,
      SnapshotName: `innoscale-ins-day-${index}`,
      Status: "ACTIVE",
      CreateTime: new Date(cutoff - 10 * 60_000 + index * 1000).toISOString(),
    }));
    const deleted: string[] = [];
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: {
        call: async (action: string, params: Record<string, unknown>) => {
          if (action === "DeleteSandboxSnapshot") deleted.push(String(params.SnapshotId));
          return action === "DescribeSandboxSnapshotList" ? { SnapshotSet: snapshots, TotalCount: snapshots.length } : {};
        },
      },
      now: () => cutoff - 60_000,
    });

    await provider.reclaimSnapshots();

    expect(deleted).toEqual([]);
  });

  it("answers whether a stored handle still names a snapshot that can be started from", async () => {
    const live = { SnapshotId: "snap-live", SnapshotName: "innoscale-ins-1", Status: "ACTIVE" };
    const asked: unknown[][] = [];
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: {
        call: async (action: string, params: Record<string, unknown>) => {
          if (action !== "DescribeSandboxSnapshotList") return {};
          const ids = params.SnapshotIds as string[];
          asked.push(ids);
          return { SnapshotSet: ids.includes("snap-live") ? [live] : [] };
        },
      },
    });

    expect(await provider.stateAvailable({ kind: "ags-snapshot", snapshotId: "snap-live" })).toBe(true);
    expect(await provider.stateAvailable({ kind: "ags-snapshot", snapshotId: "snap-gone" })).toBe(false);
    expect(await provider.stateAvailable({ kind: "ags-snapshot", snapshotId: "snap-deleting" })).toBe(false);
    expect(await provider.stateAvailable(null)).toBe(false);
    expect(asked).toEqual([["snap-live"], ["snap-gone"], ["snap-deleting"]]);
  });

  it("does not call CreateSandboxSnapshot when every slot is held by another product", async () => {
    const snapshots = Array.from({ length: 10 }, (_, index) => ({
      SnapshotId: `foreign-${index}`,
      SnapshotName: `other-product-${index}`,
      Status: "ACTIVE",
      CreateTime: "2026-12-01T00:00:00Z",
    }));
    const call = vi.fn(async (action: string) => {
      if (action === "DescribeSandboxSnapshotList") return { SnapshotSet: snapshots, TotalCount: snapshots.length };
      if (action === "CreateSandboxSnapshot") return { Snapshot: { SnapshotId: "snap-new", Status: "ACTIVE" } };
      return {};
    });
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      now: () => Date.parse("2026-12-18T00:00:00Z"),
    });

    await expect(provider.snapshotState("ins-new")).resolves.toBeNull();
    expect(call.mock.calls.map((entry) => entry[0])).not.toContain("CreateSandboxSnapshot");
    expect(call.mock.calls.map((entry) => entry[0])).not.toContain("DeleteSandboxSnapshot");
  });

  it("retries a create that loses the race for the last snapshot slot", async () => {
    const now = Date.parse("2026-12-18T00:00:00Z");
    let listed = 0;
    const snapshots = Array.from({ length: 8 }, (_, index) => ({
      SnapshotId: `snap-${index}`,
      SnapshotName: `innoscale-ins-old-${index}`,
      Status: "ACTIVE",
      CreateTime: new Date(now - (10 - index) * 60_000).toISOString(),
    }));
    let creates = 0;
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === "DescribeSandboxSnapshotList") {
        if (params.SnapshotIds) return { SnapshotSet: [{ SnapshotId: "snap-new", Status: "ACTIVE" }] };
        listed += 1;
        if (listed === 3) {
          snapshots.push(
            { SnapshotId: "snap-race-a", SnapshotName: "innoscale-ins-race-a", Status: "ACTIVE", CreateTime: "2026-12-17T00:00:00Z" },
            { SnapshotId: "snap-race-b", SnapshotName: "innoscale-ins-race-b", Status: "ACTIVE", CreateTime: "2026-12-17T00:01:00Z" },
          );
        }
        const live = snapshots.filter((snapshot) => snapshot.Status !== "DELETING");
        return { SnapshotSet: live, TotalCount: live.length };
      }
      if (action === "DeleteSandboxSnapshot") {
        const found = snapshots.find((snapshot) => snapshot.SnapshotId === params.SnapshotId);
        if (found) found.Status = "DELETING";
        return {};
      }
      if (action === "CreateSandboxSnapshot") {
        creates += 1;
        if (creates === 1) {
          throw new TencentApiError("CreateSandboxSnapshot", "LimitExceeded.SandboxSnapshot", "Current: 10, Max: 10");
        }
        return { Snapshot: { SnapshotId: "snap-new", Status: "ACTIVE" } };
      }
      return {};
    });
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      now: () => now,
    });

    await expect(provider.snapshotState("ins-new")).resolves.toEqual({ kind: "ags-snapshot", snapshotId: "snap-new" });
    expect(creates).toBe(2);
  });

  it("deletes a superseded AGS snapshot and ignores other provider states", async () => {
    const call = vi.fn(async () => ({}));
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true });
    await provider.dropState({ kind: "ags-snapshot", snapshotId: "snapshot-1" });
    await provider.dropState(null);
    await provider.dropState({ kind: "docker" });
    expect(call.mock.calls).toEqual([["DeleteSandboxSnapshot", { SnapshotId: "snapshot-1" }]]);
  });

  it("stops the instance when it never becomes healthy", async () => {
    const { call } = fakeAgs({ statuses: ["RUNNING"] });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => false, healthIntervalMs: 1 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(provider.create(input(), controller.signal)).rejects.toBeInstanceOf(SandboxProviderError);
    expect(call).toHaveBeenCalledWith("StopSandboxInstance", { InstanceId: "ins-1" });
  });

  it("fails fast when the instance fails to start", async () => {
    const { call } = fakeAgs({ statuses: ["FAILED"] });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true, healthIntervalMs: 1 });
    await expect(provider.create(input())).rejects.toThrow(/ins-1 is FAILED/);
  });

  it("surfaces quota errors from AGS as provider errors", async () => {
    const { call } = fakeAgs({ startError: new TencentApiError("StartSandboxInstance", "LimitExceeded.CPU", "cpu quota exceeded") });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call } });
    await expect(provider.create(input())).rejects.toThrow(/LimitExceeded.CPU/);
  });

  it("refuses workspaces outside the path map and state restore (not supported yet)", async () => {
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: fakeAgs() });
    await expect(provider.create(input({ workspacePath: "/etc" }))).rejects.toBeInstanceOf(SandboxConfigError);
    await expect(provider.create(input({ initialState: Buffer.from("x") }))).rejects.toThrow(/not supported on AGS yet/);
    expect(() => provider.subPathFor("/research/../etc")).toThrow(SandboxConfigError);
  });

  it("isolates scoped instances while still reporting legacy IDs for liveness only", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    const scoped = (plane: string) => ({
      InstanceId: "ins-" + plane, Status: "RUNNING", Metadata: [
        { Name: "innoscale-sandbox-v2", Value: "sbx_" + plane },
        { Name: "innoscale-control-plane", Value: plane },
        { Name: "innoscale-created-ms", Value: String(Date.parse(at)) },
      ],
    });
    const client = fakeAgs({ instances: [
      ...["pre", "pre2", "pre3", "prod"].map(scoped),
      { InstanceId: "ins-old", Status: "PAUSED", Metadata: [{ Name: "innoscale-sandbox-id", Value: "sbx_old" }] },
      { InstanceId: "ins-unscoped", Status: "RUNNING", Metadata: [{ Name: "innoscale-sandbox-v2", Value: "sbx_unowned" }] },
    ] });
    const provider = new AgsSandboxProvider({
      controlPlane: "pre3", config, credentials: { secretId: "i", secretKey: "k" }, client,
    });
    expect(await provider.list()).toEqual([
      { providerRef: "ins-pre3", sandboxId: "sbx_pre3", controlPlane: "pre3", running: true, createdAt: at },
      { providerRef: "ins-old", sandboxId: "sbx_old", running: false },
    ]);
  });

  // The plain key predates both the per-plane key and PLANE_KEY; still read so a
  // deploy does not lose track of instances an older build started.
  it("lists only instances it created and skips stopped ones", async () => {
    const { call } = fakeAgs({
      instances: [
        { InstanceId: "ins-a", Status: "RUNNING", Metadata: [{ Name: "innoscale-sandbox-id", Value: "sbx_a" }] },
        { InstanceId: "ins-b", Status: "STOPPED", Metadata: [{ Name: "innoscale-sandbox-id", Value: "sbx_b" }] },
        { InstanceId: "ins-other", Status: "RUNNING" },
      ],
    });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call } });
    await expect(provider.list()).resolves.toEqual([{ providerRef: "ins-a", sandboxId: "sbx_a", running: true }]);
  });

  it("leaves another control plane's instances out of the list, so reconcile cannot destroy them", async () => {
    // pre, pre2, pre3 and prod share one Tencent account and DescribeSandboxInstanceList
    // is account-wide; claiming a neighbour's instance makes reconcile() destroy it.
    const call = vi.fn(async (action: string, _params: Record<string, unknown>) => {
      if (action === "DescribeSandboxToolList") {
        return { SandboxToolSet: [{ ToolId: "sdt-daily", ToolName: "innoscale-runtime-daily" }] };
      }
      if (action === "DescribeSandboxInstanceList") {
        return {
          InstanceSet: [
            { InstanceId: "ins-mine", Status: "RUNNING", ToolId: "sdt-daily", Metadata: [{ Name: "innoscale-sandbox-id-daily", Value: "sbx_mine" }] },
            { InstanceId: "ins-neighbour", Status: "RUNNING", ToolId: "sdt-pre2", Metadata: [{ Name: "innoscale-sandbox-id-pre2", Value: "sbx_theirs" }] },
          ],
        };
      }
      return {};
    });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call } });

    // The per-plane key names this plane, so the instance is claimed as ours.
    await expect(provider.list()).resolves.toEqual([
      { providerRef: "ins-mine", sandboxId: "sbx_mine", controlPlane: "daily", running: true },
    ]);
    const listed = call.mock.calls.find((c) => c[0] === "DescribeSandboxInstanceList")![1] as { ToolId?: string };
    expect(listed.ToolId).toBe("sdt-daily");
  });

  it("marks new instances with a sandbox id key scoped to this control plane", async () => {
    const { call } = fakeAgs();
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: vi.fn(async () => true), healthIntervalMs: 1 });

    await provider.create(input());

    const start = call.mock.calls.find((c) => c[0] === "StartSandboxInstance")![1] as { Metadata: Array<{ Name: string; Value: string }> };
    expect(start.Metadata.map((m) => m.Name)).not.toContain("innoscale-sandbox-id");
  });

  it("treats stopping a missing instance as done and pauses without memory", async () => {
    const call = vi.fn(async (action: string) => {
      if (action === "StopSandboxInstance") throw new TencentApiError(action, "ResourceNotFound.Instance", "gone");
      return {};
    });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call } });
    await expect(provider.destroy("ins-x")).resolves.toBeUndefined();
    await provider.pause("ins-1");
    expect(call).toHaveBeenCalledWith("PauseSandboxInstance", { InstanceId: "ins-1", Memory: false });
  });

  it("isAlive retries transient DescribeSandboxInstanceList errors and preserves live sandboxes", async () => {
    let attempts = 0;
    const call = vi.fn(async (action: string) => {
      if (action === "DescribeSandboxInstanceList") {
        attempts += 1;
        if (attempts === 1) throw new TencentApiError(action, "RequestLimitExceeded", "throttled");
        return { InstanceSet: [{ InstanceId: "ins-1", Status: "RUNNING" }] };
      }
      if (action === "AcquireSandboxInstanceToken") {
        return { Token: "token-1", ExpiresAt: "2026-12-01T01:00:00Z" };
      }
      return {};
    });
    const probe = vi.fn(async () => true);
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe, healthIntervalMs: 1 });

    await expect(provider.isAlive("ins-1", "https://4096-ins-1.ap-shanghai.tencentags.com/health")).resolves.toBe(true);
    expect(attempts).toBe(2);
    expect(probe).toHaveBeenCalledTimes(1);

    const alwaysThrottled = vi.fn(async (action: string) => {
      if (action === "DescribeSandboxInstanceList") throw new TencentApiError(action, "InternalError", "temporary");
      return {};
    });
    const resilient = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call: alwaysThrottled }, healthIntervalMs: 1 });
    await expect(resilient.isAlive("ins-1", null)).resolves.toBe(true);

    const notFound = vi.fn(async (action: string) => {
      if (action === "DescribeSandboxInstanceList") throw new TencentApiError(action, "ResourceNotFound.Instance", "gone");
      return {};
    });
    const missing = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call: notFound }, healthIntervalMs: 1 });
    await expect(missing.isAlive("ins-1", null)).resolves.toBe(false);
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it("isAlive invalidates cached token and retries probe once before declaring dead", async () => {
    const { call } = fakeAgs({ statuses: ["RUNNING", "RUNNING"] });
    const probe = vi.fn(async (_url: string, headers: Record<string, string>) => headers["X-Access-Token"] === "token-2");
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      probe,
      healthIntervalMs: 1,
      now: () => Date.parse("2026-12-01T00:00:00Z"),
    });

    // Warm the cached token ("token-1").
    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "token-1" });
    await expect(provider.isAlive("ins-1", "https://4096-ins-1.ap-shanghai.tencentags.com/health")).resolves.toBe(true);
    expect(probe).toHaveBeenNthCalledWith(1, "https://4096-ins-1.ap-shanghai.tencentags.com/health", { "X-Access-Token": "token-1" });
    expect(probe).toHaveBeenNthCalledWith(2, "https://4096-ins-1.ap-shanghai.tencentags.com/health", { "X-Access-Token": "token-2" });

    const deadProbe = vi.fn(async () => false);
    const dead = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: fakeAgs({ statuses: ["RUNNING"] }),
      probe: deadProbe,
      healthIntervalMs: 1,
    });
    await expect(dead.isAlive("ins-1", "https://4096-ins-1.ap-shanghai.tencentags.com/health")).resolves.toBe(false);
    expect(deadProbe).toHaveBeenCalledTimes(2);
  });
});

describe("COS workspace directory", () => {
  const cosConfig: AgsProviderConfig = {
    ...config,
    pathMap: [{ from: "/research", to: "/" }],
    workspaceStorage: { cos: { bucketName: "bucket-1", bucketPath: "/ags-accept/workspaces" } },
  };

  it("creates the session's prefix before the instance mounts it", async () => {
    const order: string[] = [];
    const { call } = fakeAgs();
    const tracked = vi.fn(async (action: string, params: Record<string, unknown>) => {
      order.push(action);
      return call(action, params);
    });
    const prepareWorkspace = vi.fn(async () => {
      order.push("prepare");
    });
    const provider = new AgsSandboxProvider({ config: cosConfig, credentials: { secretId: "i", secretKey: "k" }, client: { call: tracked }, probe: async () => true, healthIntervalMs: 1, prepareWorkspace });

    await provider.create(input());

    expect(prepareWorkspace).toHaveBeenCalledWith("bucket-1", "ags-accept/workspaces/u1/proj/.keep");
    expect(order.indexOf("prepare")).toBeLessThan(order.indexOf("StartSandboxInstance"));
    const start = tracked.mock.calls.find((c) => c[0] === "StartSandboxInstance")![1] as { MountOptions: unknown };
    expect(start.MountOptions).toEqual([{ Name: "workspace", SubPath: "u1/proj" }]);
  });

  it("does not start a sandbox whose workspace directory could not be created", async () => {
    const { call } = fakeAgs();
    const provider = new AgsSandboxProvider({
      config: cosConfig, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true,
      prepareWorkspace: async () => { throw new Error("AccessDenied"); },
    });
    await expect(provider.create(input())).rejects.toThrow(/Could not create the workspace directory ags-accept\/workspaces\/u1\/proj\/.keep in bucket-1: AccessDenied/);
    expect(call.mock.calls.some((c) => c[0] === "StartSandboxInstance")).toBe(false);
  });

  it("refuses a COS workspace mount without a way to create the directory", async () => {
    const { call } = fakeAgs();
    const provider = new AgsSandboxProvider({ config: cosConfig, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true });
    await expect(provider.create(input())).rejects.toBeInstanceOf(SandboxConfigError);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("buildAgsToolSpec", () => {
  it("describes a non-privileged custom tool with the general spec, probe and workspace mount", () => {
    const spec = buildAgsToolSpec({
      toolName: "innoscale-runtime-prod",
      image: "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2",
      imageRegistryType: "personal",
      port: 4096,
      healthPath: "/api/info",
      command: ["/usr/bin/tini"],
      args: ["--", "/usr/local/bin/innoscale-opencode-entrypoint"],
      env: { INNOSCALE_ENVD: "on", INNOSCALE_RELAY_BASE_URL: "http://relay/v1" },
      roleArn: "qcs::cam::uin/1:roleName/innoscale-ags",
      workspaceStorage: { cfs: { fileSystemId: "cfs-1", path: "/workspaces" } },
      dataStorage: { cfs: { fileSystemId: "cfs-1", path: "/data" } },
      network: { mode: "VPC", subnetIds: ["subnet-1"], securityGroupIds: ["sg-sandbox"] },
    });
    expect(spec).toMatchObject({
      ToolType: "custom",
      RoleArn: "qcs::cam::uin/1:roleName/innoscale-ags",
      NetworkConfiguration: { NetworkMode: "VPC", VpcConfig: { SubnetIds: ["subnet-1"], SecurityGroupIds: ["sg-sandbox"] } },
      CustomConfiguration: {
        Command: ["/usr/bin/tini"],
        Args: ["--", "/usr/local/bin/innoscale-opencode-entrypoint"],
        Env: [
          { Name: "INNOSCALE_ENVD", Value: "on" },
          { Name: "INNOSCALE_RELAY_BASE_URL", Value: "http://relay/v1" },
        ],
        Resources: { CPU: "4", Memory: "8Gi", Storage: "10Gi" },
        Ports: [{ Port: 4096 }, { Port: 49983 }],
        Probe: {
          HttpGet: { Path: "/api/info", Port: 49983 },
          ReadyTimeoutMs: 30_000,
          ProbeTimeoutMs: 1_000,
          SuccessThreshold: 1,
        },
        SecurityContext: { Privileged: false },
      },
    });
    // AGS fails a start after FailureThreshold failed probes regardless of ReadyTimeoutMs;
    // the threshold must cover the whole ready window (OpenCode needs ~9s on AGS).
    const probe = (spec as { CustomConfiguration: { Probe: { FailureThreshold: number; ProbePeriodMs: number; ReadyTimeoutMs: number } } }).CustomConfiguration.Probe;
    expect(probe.FailureThreshold * probe.ProbePeriodMs).toBeGreaterThanOrEqual(probe.ReadyTimeoutMs);
    expect(spec.StorageMounts).toEqual([
      { Name: "workspace", MountPath: "/workspace", ReadOnly: false, StorageSource: { Cfs: { FileSystemId: "cfs-1", Path: "/workspaces" } } },
      { Name: "data", MountPath: "/data/opencode", ReadOnly: false, StorageSource: { Cfs: { FileSystemId: "cfs-1", Path: "/data" } } },
    ]);
  });
});

describe("data directory storage", () => {
  const base = {
    toolName: "t", image: "i", imageRegistryType: "personal" as const, port: 4096, healthPath: "/health", command: ["/usr/bin/tini"],
    workspaceStorage: { cos: { bucketName: "b", bucketPath: "/w" } }, network: { mode: "PUBLIC" as const },
  };
  it("refuses COS for /data/opencode (SQLite cannot chmod there) and keeps CFS", () => {
    expect(() => buildAgsToolSpec({ ...base, dataStorage: { cos: { bucketName: "b", bucketPath: "/d" } } })).toThrow(/cannot be a COS mount/);
    expect(() => buildAgsToolSpec({ ...base, dataStorage: { cfs: { fileSystemId: "cfs-1", path: "/d" } } })).not.toThrow();
    expect(() => readBrokerConfig({
      SANDBOX_MODE: "remote", SANDBOX_PROVIDER: "ags", SANDBOX_RUNTIME_IMAGE: "x", SANDBOX_AGS_TOOL_NAME: "t", SANDBOX_AGS_PATH_MAP: "/research=/",
      SANDBOX_AGS_DATA_STORAGE: JSON.stringify({ cos: { bucketName: "b", bucketPath: "/d" } }),
    })).toThrow(/cannot be COS/);
  });
});

describe("AGS configuration", () => {
  const env = {
    SANDBOX_MODE: "remote",
    SANDBOX_PROVIDER: "ags",
    SANDBOX_RUNTIME_IMAGE: "innoscale-opencode-runtime:v2",
    SANDBOX_AGS_TOOL_NAME: "innoscale-runtime-daily",
    SANDBOX_AGS_PATH_MAP: "/research=/workspaces",
  };

  it("needs a tool name, credentials and a path map", () => {
    expect(() => readBrokerConfig({ ...env, SANDBOX_AGS_TOOL_NAME: undefined })).toThrow(/SANDBOX_AGS_TOOL_NAME/);
    expect(() => createProvider(readBrokerConfig(env), env)).toThrow(/TENCENTCLOUD_SECRET_ID/);
    const creds = { TENCENTCLOUD_SECRET_ID: "i", TENCENTCLOUD_SECRET_KEY: "k" };
    expect(() => createProvider(readBrokerConfig({ ...env, SANDBOX_AGS_PATH_MAP: "" }), { ...env, ...creds })).toThrow(/SANDBOX_AGS_PATH_MAP/);
    const provider = createProvider(readBrokerConfig(env), { ...env, ...creds });
    expect(provider.name).toBe("ags");
    expect(readBrokerConfig(env).ags.domain).toBe("ap-shanghai.tencentags.com");
  });

  it("enables AGS checkpoints now that envd exec and snapshot restore exist", () => {
    const creds = { TENCENTCLOUD_SECRET_ID: "i", TENCENTCLOUD_SECRET_KEY: "k" };
    const cos = { COS_BUCKET: "b", COS_REGION: "ap-shanghai", COS_SECRET_ID: "i", COS_SECRET_KEY: "k" };
    const provider = createProvider(readBrokerConfig(env), { ...env, ...creds });
    expect(provider.exec).toBeDefined();
    expect(provider.supportsRestore).toBe(true);
    expect(createCheckpoints(readBrokerConfig(env), provider, { ...env, ...cos })).toBeDefined();
    expect(createCheckpoints(readBrokerConfig({ ...env, SANDBOX_CHECKPOINTS: "cos" }), provider, { ...env, ...cos })).toBeDefined();
  });
});

describe("tc3Authorization", () => {
  it("produces the documented header shape", () => {
    const header = tc3Authorization({
      credentials: { secretId: "AKIDEXAMPLE", secretKey: "secret" },
      service: "ags",
      host: "ags.tencentcloudapi.com",
      payload: "{}",
      timestamp: Date.parse("2026-12-01T08:00:00Z") / 1000,
    });
    expect(header).toMatch(
      /^TC3-HMAC-SHA256 Credential=AKIDEXAMPLE\/2026-12-01\/ags\/tc3_request, SignedHeaders=content-type;host, Signature=[0-9a-f]{64}$/,
    );
  });
});

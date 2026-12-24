import { describe, expect, it, vi } from "vitest";
import { readBrokerConfig } from "../config";
import { SandboxCheckpointError, SandboxConfigError, SandboxPausedQuotaError, SandboxProviderError, SandboxSnapshotQuotaError } from "../errors";
import { createCheckpoints, createProvider } from "../index";
import { GENERAL_TIER } from "../tiers";
import type { ProviderCreateInput } from "../types";
import { AgsSandboxProvider, buildAgsToolSpec, type AgsProviderConfig } from "./ags";
import { TencentApiError, tc3Authorization } from "./tencent-api";

const config: AgsProviderConfig = {
  region: "ap-shanghai",
  toolName: "innoscale-runtime-daily",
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
    expect(start.Metadata).toContainEqual({ Name: "innoscale-sandbox-id", Value: "sbx_abc" });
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
    expect(start.CustomConfiguration).toMatchObject({
      Env: [
        { Name: "INNOSCALE_SANDBOX_ID", Value: "sbx_abc" },
        { Name: "INNOSCALE_RELAY_API_KEY", Value: "fresh-token" },
      ],
    });
  });

  it("caches access tokens and refreshes them before they expire", async () => {
    const { call } = fakeAgs({ statuses: ["RUNNING"] });
    let now = Date.parse("2026-12-01T00:00:00Z");
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true, now: () => now });

    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "token-1" });
    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "token-1" });
    now = Date.parse("2026-12-01T00:56:00Z"); // within 5 min of expiry
    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "token-2" });
  });

  it("falls back to TrafficToken only when AGS returns no Token", async () => {
    const call = vi.fn(async (action: string) =>
      action === "AcquireSandboxInstanceToken" ? { TrafficToken: "traffic-only", ExpiresAt: "2026-12-01T01:00:00Z" } : {},
    );
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true });
    expect(await provider.accessHeaders("ins-9")).toEqual({ "X-Access-Token": "traffic-only" });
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

  it("proactively evicts oldest owned PAUSED instances before pause without touching foreign instances", async () => {
    const stopped: string[] = [];
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === "DescribeSandboxInstanceList") {
        return {
          InstanceSet: [
            { InstanceId: "ins-foreign", Status: "PAUSED", CreateTime: "2026-12-01T00:00:00Z" },
            {
              InstanceId: "ins-old",
              Status: "PAUSED",
              CreateTime: "2026-12-02T00:00:00Z",
              Metadata: [{ Name: "innoscale-sandbox-id", Value: "sbx_old" }],
            },
            {
              InstanceId: "ins-mid",
              Status: "PAUSED",
              CreateTime: "2026-12-03T00:00:00Z",
              Metadata: [{ Name: "innoscale-sandbox-id", Value: "sbx_mid" }],
            },
          ],
        };
      }
      if (action === "StopSandboxInstance") {
        stopped.push(String(params.InstanceId));
        return {};
      }
      return {};
    });
    const provider = new AgsSandboxProvider({
      config: { ...config, maxPaused: 2 },
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
    });
    await provider.pause("ins-new");
    expect(stopped).toEqual(["ins-old"]);
    expect(call).toHaveBeenCalledWith("PauseSandboxInstance", { InstanceId: "ins-new", Memory: false });
  });

  it("reactively evicts an owned PAUSED instance on LimitExceeded.PausedInstance and retries pause", async () => {
    let pauseAttempts = 0;
    const stopped: string[] = [];
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === "DescribeSandboxInstanceList") {
        if (pauseAttempts === 0) return { InstanceSet: [] };
        return {
          InstanceSet: [
            {
              InstanceId: "ins-old",
              Status: "PAUSED",
              CreateTime: "2026-12-01T00:00:00Z",
              Metadata: [{ Name: "innoscale-sandbox-id", Value: "sbx_old" }],
            },
          ],
        };
      }
      if (action === "PauseSandboxInstance") {
        pauseAttempts += 1;
        if (pauseAttempts === 1) {
          throw new TencentApiError(action, "LimitExceeded.PausedInstance", "paused limit reached");
        }
        return {};
      }
      if (action === "StopSandboxInstance") {
        stopped.push(String(params.InstanceId));
        return {};
      }
      return {};
    });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call } });
    await provider.pause("ins-new");
    expect(pauseAttempts).toBe(2);
    expect(stopped).toEqual(["ins-old"]);
  });

  it("throws SandboxPausedQuotaError when PAUSED quota is full of foreign instances or maxPaused=0", async () => {
    const call = vi.fn(async (action: string) => {
      if (action === "DescribeSandboxInstanceList") {
        return {
          InstanceSet: [{ InstanceId: "ins-foreign", Status: "PAUSED", CreateTime: "2026-12-01T00:00:00Z" }],
        };
      }
      if (action === "PauseSandboxInstance") {
        throw new TencentApiError(action, "LimitExceeded.PausedInstance", "paused limit reached");
      }
      return {};
    });
    const providerFull = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call } });
    await expect(providerFull.pause("ins-new")).rejects.toBeInstanceOf(SandboxPausedQuotaError);

    const noPauseCall = vi.fn(async () => ({}));
    const providerDisabled = new AgsSandboxProvider({
      config: { ...config, maxPaused: 0 },
      credentials: { secretId: "i", secretKey: "k" },
      client: { call: noPauseCall },
    });
    await expect(providerDisabled.pause("ins-new")).rejects.toBeInstanceOf(SandboxPausedQuotaError);
    expect(noPauseCall).not.toHaveBeenCalledWith("PauseSandboxInstance", expect.anything());
  });

  it("U59: dropState ignores already-deleted snapshots", async () => {
    const call = vi.fn(async (action: string) => {
      if (action === "DeleteSandboxSnapshot") throw new TencentApiError(action, "ResourceNotFound.Snapshot", "gone");
      return {};
    });
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call } });
    await expect(provider.dropState({ kind: "ags-snapshot", snapshotId: "snap-missing" })).resolves.toBeUndefined();
  });

  it("U59: evicts oldest innoscale- snapshots proactively to stay below maxSnapshots without touching foreign snapshots", async () => {
    const snapshots = [
      { SnapshotId: "snap-foreign", SnapshotName: "manual-ops-backup", Status: "ACTIVE", CreateTime: "2026-12-01T00:00:00Z" },
      { SnapshotId: "snap-old-1", SnapshotName: "innoscale-ins-a-1000", Status: "ACTIVE", CreateTime: "2026-12-02T00:00:00Z" },
      { SnapshotId: "snap-old-2", SnapshotName: "innoscale-ins-b-2000", Status: "ACTIVE", CreateTime: "2026-12-03T00:00:00Z" },
      { SnapshotId: "snap-new-3", SnapshotName: "innoscale-ins-c-3000", Status: "ACTIVE", CreateTime: "2026-12-04T00:00:00Z" },
    ];
    const order: string[] = [];
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      order.push(action);
      if (action === "DescribeSandboxSnapshotList") {
        if (params.SnapshotIds) return { SnapshotSet: [{ SnapshotId: "snap-fresh", Status: "ACTIVE" }] };
        return { SnapshotSet: snapshots };
      }
      if (action === "CreateSandboxSnapshot") {
        return { Snapshot: { SnapshotId: "snap-fresh", Status: "CREATING" } };
      }
      return {};
    });
    const logger = { warn: vi.fn(), error: vi.fn() };
    const provider = new AgsSandboxProvider({
      config: { ...config, maxSnapshots: 3 },
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      snapshotPollIntervalMs: 1,
      now: () => Date.parse("2026-12-05T00:00:00Z"),
      logger,
    });

    const state = await provider.snapshotState("ins-live");
    expect(state).toEqual({ kind: "ags-snapshot", snapshotId: "snap-fresh" });
    const deletedIds = call.mock.calls.filter((c) => c[0] === "DeleteSandboxSnapshot").map((c) => (c[1] as { SnapshotId: string }).SnapshotId);
    expect(deletedIds).toEqual(["snap-old-1"]);
    expect(deletedIds).not.toContain("snap-foreign");
    expect(order.indexOf("DeleteSandboxSnapshot")).toBeLessThan(order.indexOf("CreateSandboxSnapshot"));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("evicted oldest InnoScale snapshot"),
      expect.objectContaining({ snapshotId: "snap-old-1" }),
    );
  });

  it("U59: evicts oldest LRU snapshot, alerts error, and retries when LimitExceeded.SandboxSnapshot hits", async () => {
    let listCount = 0;
    let createCalls = 0;
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === "DescribeSandboxSnapshotList") {
        if (params.SnapshotIds) return { SnapshotSet: [{ SnapshotId: "snap-retry", Status: "ACTIVE" }] };
        listCount += 1;
        return {
          SnapshotSet: [
            { SnapshotId: "snap-1", SnapshotName: "innoscale-1", Status: "ACTIVE", CreateTime: "2026-12-01T00:00:00Z" },
            { SnapshotId: "snap-2", SnapshotName: "innoscale-2", Status: "ACTIVE", CreateTime: "2026-12-02T00:00:00Z" },
          ],
        };
      }
      if (action === "CreateSandboxSnapshot") {
        createCalls += 1;
        if (createCalls === 1) {
          throw new TencentApiError(action, "LimitExceeded.SandboxSnapshot", "account snapshot quota reached");
        }
        return { Snapshot: { SnapshotId: "snap-retry", Status: "CREATING" } };
      }
      return {};
    });
    const logger = { warn: vi.fn(), error: vi.fn() };
    const provider = new AgsSandboxProvider({
      config: { ...config, maxSnapshots: 10 },
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      snapshotPollIntervalMs: 1,
      logger,
    });

    await expect(provider.snapshotState("ins-9")).resolves.toEqual({ kind: "ags-snapshot", snapshotId: "snap-retry" });
    expect(listCount).toBe(2);
    expect(createCalls).toBe(2);
    expect(call).toHaveBeenCalledWith("DeleteSandboxSnapshot", { SnapshotId: "snap-1" });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("LimitExceeded.SandboxSnapshot"),
      expect.objectContaining({ providerRef: "ins-9" }),
    );
  });

  it("U59: throws SandboxSnapshotQuotaError and logs error when quota is full and nothing can be evicted", async () => {
    const call = vi.fn(async (action: string) => {
      if (action === "DescribeSandboxSnapshotList") {
        return {
          SnapshotSet: [{ SnapshotId: "snap-foreign-only", SnapshotName: "other-project", Status: "ACTIVE" }],
        };
      }
      if (action === "CreateSandboxSnapshot") {
        throw new TencentApiError(action, "LimitExceeded.SandboxSnapshot", "quota reached");
      }
      return {};
    });
    const logger = { warn: vi.fn(), error: vi.fn() };
    const provider = new AgsSandboxProvider({
      config,
      credentials: { secretId: "i", secretKey: "k" },
      client: { call },
      logger,
    });

    const err = await provider.snapshotState("ins-blocked").catch((e) => e);
    expect(err).toBeInstanceOf(SandboxSnapshotQuotaError);
    expect(err).toBeInstanceOf(SandboxCheckpointError);
    expect(err).toMatchObject({ code: "sandbox_snapshot_quota_exceeded", httpStatus: 409 });
    expect(logger.error).toHaveBeenCalled();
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

  it("isolates AGS instances and snapshots per CONTROL_PLANE_ENV via metadata and snapshot prefix", async () => {
    const creds = { TENCENTCLOUD_SECRET_ID: "i", TENCENTCLOUD_SECRET_KEY: "k" };
    const stoppedInstances: string[] = [];
    const deletedSnapshots: string[] = [];
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      switch (action) {
        case "StartSandboxInstance":
          return { Instance: { InstanceId: "ins-pre3-1", Status: "RUNNING" } };
        case "DescribeSandboxInstanceList":
          if (params.InstanceIds) {
            return { InstanceSet: [{ InstanceId: "ins-pre3-1", Status: "RUNNING" }] };
          }
          return {
            InstanceSet: [
              {
                InstanceId: "ins-pre3-old",
                Status: "PAUSED",
                CreateTime: "2026-12-01T00:00:00Z",
                Metadata: [
                  { Name: "innoscale-sandbox-id", Value: "sbx_pre3" },
                  { Name: "innoscale-control-plane", Value: "pre3" },
                ],
              },
              {
                InstanceId: "ins-prod",
                Status: "PAUSED",
                CreateTime: "2026-12-01T00:00:00Z",
                Metadata: [
                  { Name: "innoscale-sandbox-id", Value: "sbx_prod" },
                  { Name: "innoscale-control-plane", Value: "prod" },
                ],
              },
              {
                InstanceId: "ins-legacy",
                Status: "RUNNING",
                Metadata: [{ Name: "innoscale-sandbox-id", Value: "sbx_legacy" }],
              },
            ],
          };
        case "StopSandboxInstance":
          stoppedInstances.push(String(params.InstanceId));
          return {};
        case "DescribeSandboxSnapshotList":
          if (params.SnapshotIds) {
            return { SnapshotSet: [{ SnapshotId: "snap-new", Status: "ACTIVE" }] };
          }
          return {
            SnapshotSet: [
              { SnapshotId: "snap-pre3-1", SnapshotName: "innoscale-pre3-old-1", Status: "ACTIVE", CreateTime: "2026-12-01T00:00:00Z" },
              { SnapshotId: "snap-prod-1", SnapshotName: "innoscale-prod-old-1", Status: "ACTIVE", CreateTime: "2026-12-01T00:00:00Z" },
            ],
          };
        case "CreateSandboxSnapshot":
          return { Snapshot: { SnapshotId: "snap-new", Status: "CREATING" } };
        case "DeleteSandboxSnapshot":
          deletedSnapshots.push(String(params.SnapshotId));
          return {};
        case "AcquireSandboxInstanceToken":
          return { Token: "tok-1", ExpiresAt: "2026-12-01T01:00:00Z" };
        default:
          return {};
      }
    });

    const provider = new AgsSandboxProvider({
      config: { ...config, controlPlane: "pre3", maxPaused: 1, maxSnapshots: 1 },
      credentials: { secretId: creds.TENCENTCLOUD_SECRET_ID, secretKey: creds.TENCENTCLOUD_SECRET_KEY },
      client: { call },
      probe: async () => true,
      healthIntervalMs: 1,
      snapshotPollIntervalMs: 1,
    });

    // Inject CONTROL_PLANE_ENV via createProvider and inspect create() Metadata as well.
    const fromEnv = createProvider(
      readBrokerConfig({ ...env, CONTROL_PLANE_ENV: "pre3" }),
      { ...env, ...creds, CONTROL_PLANE_ENV: "pre3" },
    );
    expect(fromEnv.name).toBe("ags");

    await provider.create(input());
    const startCall = call.mock.calls.find((c) => c[0] === "StartSandboxInstance")![1] as { Metadata: unknown[] };
    expect(startCall.Metadata).toContainEqual({ Name: "innoscale-control-plane", Value: "pre3" });

    // list() only sees pre3 instances, never prod or untagged legacy ones.
    await expect(provider.list()).resolves.toEqual([
      { providerRef: "ins-pre3-old", sandboxId: "sbx_pre3", running: false },
    ]);

    // Pause evicts only pre3 paused instances, leaving prod untouched.
    await provider.pause("ins-pre3-1");
    expect(stoppedInstances).toEqual(["ins-pre3-old"]);

    // Snapshot creation uses innoscale-pre3-* prefix and only evicts pre3 snapshots.
    await expect(provider.snapshotState("ins-pre3-1")).resolves.toEqual({ kind: "ags-snapshot", snapshotId: "snap-new" });
    const createSnap = call.mock.calls.find((c) => c[0] === "CreateSandboxSnapshot")![1] as { SnapshotName: string };
    expect(createSnap.SnapshotName.startsWith("innoscale-pre3-")).toBe(true);
    expect(deletedSnapshots).toEqual(["snap-pre3-1"]);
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

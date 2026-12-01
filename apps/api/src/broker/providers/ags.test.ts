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
  domain: "ap-shanghai.tencentags.com",
  instanceTimeout: "24h",
  workspaceMount: "workspace",
  pathMap: [{ from: "/research", to: "/workspaces" }],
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
        return { Token: "envd-token", TrafficToken: `traffic-${tokenCount}`, ExpiresAt: "2026-12-01T01:00:00Z" };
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
      MountOptions: [{ Name: "workspace", SubPath: "/workspaces/u1/proj" }],
      CustomConfiguration: { Resources: { CPU: "4", Memory: "8Gi", Storage: "10Gi" } },
    });
    expect(start.Metadata).toContainEqual({ Key: "innoscale-sandbox-id", Value: "sbx_abc" });
    expect(start.CustomConfiguration.Env).toContainEqual({ Name: "INNOSCALE_RELAY_TOKEN", Value: "t" });
    // Health checked with the traffic token, only after the instance was RUNNING.
    expect(probe).toHaveBeenCalledWith("https://4096-ins-1.ap-shanghai.tencentags.com/health", { "X-Access-Token": "traffic-1" }, undefined);
  });

  it("caches access tokens and refreshes them before they expire", async () => {
    const { call } = fakeAgs({ statuses: ["RUNNING"] });
    let now = Date.parse("2026-12-01T00:00:00Z");
    const provider = new AgsSandboxProvider({ config, credentials: { secretId: "i", secretKey: "k" }, client: { call }, probe: async () => true, now: () => now });

    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "traffic-1" });
    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "traffic-1" });
    now = Date.parse("2026-12-01T00:56:00Z"); // within 5 min of expiry
    expect(await provider.accessHeaders("ins-1")).toEqual({ "X-Access-Token": "traffic-2" });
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
        { InstanceId: "ins-a", Status: "RUNNING", Metadata: [{ Key: "innoscale-sandbox-id", Value: "sbx_a" }] },
        { InstanceId: "ins-b", Status: "STOPPED", Metadata: [{ Key: "innoscale-sandbox-id", Value: "sbx_b" }] },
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
});

describe("buildAgsToolSpec", () => {
  it("describes a non-privileged custom tool with the general spec, probe and workspace mount", () => {
    const spec = buildAgsToolSpec({
      toolName: "innoscale-runtime-prod",
      image: "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2",
      imageRegistryType: "personal",
      port: 4096,
      healthPath: "/health",
      workspaceStorage: { cfs: { fileSystemId: "cfs-1", path: "/workspaces" } },
      network: { mode: "VPC", subnetIds: ["subnet-1"], securityGroupIds: ["sg-sandbox"] },
    });
    expect(spec).toMatchObject({
      ToolType: "custom",
      NetworkConfiguration: { NetworkMode: "VPC", VpcConfig: { SubnetIds: ["subnet-1"], SecurityGroupIds: ["sg-sandbox"] } },
      StorageMounts: [{ Name: "workspace", MountPath: "/workspace", StorageSource: { Cfs: { FileSystemId: "cfs-1", Path: "/workspaces" } } }],
      CustomConfiguration: {
        Resources: { CPU: "4", Memory: "8Gi", Storage: "10Gi" },
        Ports: [{ Port: 4096 }],
        Probe: { HttpGet: { Path: "/health", Port: 4096 } },
        SecurityContext: { Privileged: false },
      },
    });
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

  it("keeps checkpoints off on AGS until exec is available, and refuses to require them", () => {
    const creds = { TENCENTCLOUD_SECRET_ID: "i", TENCENTCLOUD_SECRET_KEY: "k" };
    const cos = { COS_BUCKET: "b", COS_REGION: "ap-shanghai", COS_SECRET_ID: "i", COS_SECRET_KEY: "k" };
    const provider = createProvider(readBrokerConfig(env), { ...env, ...creds });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(createCheckpoints(readBrokerConfig(env), provider, { ...env, ...cos })).toBeUndefined();
    warn.mockRestore();
    expect(() => createCheckpoints(readBrokerConfig({ ...env, SANDBOX_CHECKPOINTS: "cos" }), provider, { ...env, ...cos })).toThrow(SandboxConfigError);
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

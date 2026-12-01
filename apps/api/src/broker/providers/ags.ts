import { SandboxConfigError, SandboxProviderError } from "../errors";
import type {
  LiveProviderInstance,
  ProviderCreateInput,
  ProviderInstance,
  RuntimeImage,
  SandboxProvider,
} from "../types";
import { TencentApiClient, TencentApiError, type TencentCredentials } from "./tencent-api";

/**
 * Tencent Cloud Agent Sandbox (AGS) provider — the default online provider
 * (Sandbox 需求 §4.2). Control-plane calls only; verified against the API
 * signature and read-only calls, not yet against a running instance.
 *
 * Model:
 * - One sandbox tool (template) per environment, created once by ops
 *   (see buildAgsToolSpec): runtime image, 4C/8Gi/10Gi, port, probe, network,
 *   and a storage mount named `workspace`.
 * - One AGS instance per sandbox, started from that tool; the workspace is
 *   the tool's mount narrowed with a per-instance SubPath (L0).
 * - The runtime is reached at https://{port}-{instanceId}.{domain} with an
 *   X-Access-Token header; tokens are fetched per instance and refreshed.
 *
 * Not yet: exec inside the sandbox (envd), so L2 checkpoints are off on AGS.
 */
export interface AgsProviderConfig {
  region: string;
  /** Sandbox tool (template) name for this environment. */
  toolName: string;
  /** Data-plane domain, default `{region}.tencentags.com`. */
  domain: string;
  /** AGS auto-stops an instance after this; the broker's idle TTL normally acts first. Max 24h. */
  instanceTimeout: string;
  /** Storage mount name in the tool that holds workspaces. */
  workspaceMount: string;
  /** Map from stored workspace path prefix to the SubPath inside that mount. */
  pathMap: Array<{ from: string; to: string }>;
}

/** The one API method the provider needs; injectable for tests. */
export interface AgsApi {
  call(action: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface AgsProviderOptions {
  config: AgsProviderConfig;
  credentials: TencentCredentials;
  client?: AgsApi;
  probe?: (url: string, headers: Record<string, string>, signal?: AbortSignal) => Promise<boolean>;
  healthIntervalMs?: number;
  now?: () => number;
}

interface AgsInstance {
  InstanceId: string;
  Status: string;
  Metadata?: Array<{ Key?: string; Value?: string }>;
}

const SANDBOX_ID_KEY = "innoscale-sandbox-id";
/** Refresh tokens this long before AGS says they expire. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

async function probeWithHeaders(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(url, { headers, signal, redirect: "manual" });
    await response.body?.cancel();
    return response.status < 500;
  } catch {
    return false;
  }
}

export class AgsSandboxProvider implements SandboxProvider {
  readonly name = "ags" as const;
  private readonly config: AgsProviderConfig;
  private readonly client: AgsApi;
  private readonly probe: NonNullable<AgsProviderOptions["probe"]>;
  private readonly healthIntervalMs: number;
  private readonly now: () => number;
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly ports = new Map<string, number>();

  constructor(options: AgsProviderOptions) {
    this.config = options.config;
    this.client =
      options.client ??
      new TencentApiClient({ credentials: options.credentials, service: "ags", version: "2025-09-20", region: options.config.region });
    this.probe = options.probe ?? probeWithHeaders;
    this.healthIntervalMs = options.healthIntervalMs ?? 1000;
    this.now = options.now ?? Date.now;
  }

  private async api<T = Record<string, unknown>>(action: string, params: Record<string, unknown>): Promise<T> {
    return (await this.client.call(action, params)) as T;
  }

  /** Map the stored workspace path to the SubPath inside the tool's workspace mount. */
  subPathFor(workspacePath: string): string {
    const normalized = workspacePath.replace(/\/+$/, "");
    if (!normalized.startsWith("/") || normalized.split("/").includes("..")) {
      throw new SandboxConfigError(`Workspace path "${workspacePath}" must be absolute`);
    }
    for (const { from, to } of this.config.pathMap) {
      if (normalized === from || normalized.startsWith(`${from}/`)) {
        const rest = normalized.slice(from.length);
        return `${to.replace(/\/+$/, "")}${rest}` || "/";
      }
    }
    throw new SandboxConfigError(`Workspace path "${workspacePath}" is outside SANDBOX_AGS_PATH_MAP; refusing to mount it`);
  }

  endpointFor(instanceId: string, port: number): string {
    return `https://${port}-${instanceId}.${this.config.domain}`;
  }

  async create(input: ProviderCreateInput, signal?: AbortSignal): Promise<ProviderInstance> {
    if (input.initialState) {
      // Needs exec/file upload through envd before the runtime starts; not wired yet.
      throw new SandboxProviderError("Restoring runtime state is not supported on AGS yet");
    }
    let instanceId: string | null = null;
    try {
      const started = await this.api<{ Instance?: AgsInstance }>("StartSandboxInstance", {
        ToolName: this.config.toolName,
        Timeout: this.config.instanceTimeout,
        // Idempotent per sandbox: a retried ensure cannot start a second instance.
        ClientToken: input.sandboxId.slice(0, 64),
        AuthMode: "TOKEN",
        MountOptions: [{ Name: this.config.workspaceMount, SubPath: this.subPathFor(input.workspacePath) }],
        Metadata: [
          { Key: SANDBOX_ID_KEY, Value: input.sandboxId },
          { Key: "innoscale-user", Value: input.userId },
          { Key: "innoscale-session", Value: input.sessionId },
          { Key: "innoscale-pin", Value: input.runtime.pinId ?? "unknown" },
        ],
        CustomConfiguration: {
          Env: [
            { Name: "INNOSCALE_SANDBOX_ID", Value: input.sandboxId },
            ...Object.entries(input.env).map(([Name, Value]) => ({ Name, Value })),
          ],
          Resources: {
            CPU: String(input.tier.cpu),
            Memory: `${Math.round(input.tier.memoryMiB / 1024)}Gi`,
            Storage: `${input.tier.diskGiB}Gi`,
          },
        },
      });
      instanceId = started.Instance?.InstanceId ?? null;
      if (!instanceId) throw new Error("StartSandboxInstance returned no instance");
      this.ports.set(instanceId, input.runtime.port);

      await this.waitRunning(instanceId, signal);
      const endpoint = this.endpointFor(instanceId, input.runtime.port);
      await this.waitHealthy(instanceId, `${endpoint}${input.runtime.healthPath}`, signal);
      return { providerRef: instanceId, endpoint };
    } catch (error) {
      if (instanceId) await this.destroy(instanceId).catch(() => undefined);
      if (error instanceof SandboxConfigError || error instanceof SandboxProviderError) throw error;
      throw new SandboxProviderError(error instanceof Error ? error.message : String(error), error);
    }
  }

  async destroy(providerRef: string): Promise<void> {
    this.tokens.delete(providerRef);
    try {
      await this.api("StopSandboxInstance", { InstanceId: providerRef });
    } catch (error) {
      if (error instanceof TencentApiError && /NotFound|NotExist/i.test(error.code)) return;
      throw error;
    }
  }

  async list(): Promise<LiveProviderInstance[]> {
    const out: LiveProviderInstance[] = [];
    let nextToken: string | undefined;
    do {
      const page = await this.api<{ InstanceSet?: AgsInstance[]; NextToken?: string }>("DescribeSandboxInstanceList", {
        MaxResults: 100,
        ...(nextToken ? { NextToken: nextToken } : {}),
      });
      for (const instance of page.InstanceSet ?? []) {
        if (instance.Status === "STOPPED") continue;
        const sandboxId = instance.Metadata?.find((m) => m.Key === SANDBOX_ID_KEY)?.Value ?? null;
        // Instances without our metadata belong to someone else on the account; never touch them.
        if (!sandboxId) continue;
        out.push({ providerRef: instance.InstanceId, sandboxId, running: instance.Status === "RUNNING" });
      }
      nextToken = page.NextToken || undefined;
    } while (nextToken);
    return out;
  }

  async isAlive(providerRef: string, endpoint: string | null): Promise<boolean> {
    try {
      const status = await this.status(providerRef);
      if (status !== "RUNNING") return false;
    } catch {
      return false;
    }
    if (!endpoint) return true;
    return this.probe(endpoint, await this.accessHeaders(providerRef));
  }

  async pause(providerRef: string): Promise<void> {
    // Disk-only pause: memory pauses are costlier and the runtime restarts cleanly.
    await this.api("PauseSandboxInstance", { InstanceId: providerRef, Memory: false });
    this.tokens.delete(providerRef);
  }

  async resume(providerRef: string, runtime: RuntimeImage): Promise<ProviderInstance> {
    await this.api("ResumeSandboxInstance", { InstanceId: providerRef, Timeout: this.config.instanceTimeout });
    this.ports.set(providerRef, runtime.port);
    await this.waitRunning(providerRef);
    const endpoint = this.endpointFor(providerRef, runtime.port);
    await this.waitHealthy(providerRef, `${endpoint}${runtime.healthPath}`);
    return { providerRef, endpoint };
  }

  /**
   * Headers the Gateway must send with every request to the runtime
   * endpoint. Cached per instance and refreshed before expiry.
   */
  async accessHeaders(providerRef: string): Promise<Record<string, string>> {
    const cached = this.tokens.get(providerRef);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
      return { "X-Access-Token": cached.token };
    }
    const result = await this.api<{ Token?: string; TrafficToken?: string; ExpiresAt?: string }>(
      "AcquireSandboxInstanceToken",
      { InstanceId: providerRef },
    );
    // TrafficToken covers ports other than envd (49983); older responses only carry Token.
    const token = result.TrafficToken || result.Token;
    if (!token) throw new SandboxProviderError("AcquireSandboxInstanceToken returned no token");
    const expiresAt = result.ExpiresAt ? Date.parse(result.ExpiresAt) : this.now() + 30 * 60 * 1000;
    this.tokens.set(providerRef, { token, expiresAt });
    return { "X-Access-Token": token };
  }

  private async status(instanceId: string): Promise<string | null> {
    const page = await this.api<{ InstanceSet?: AgsInstance[] }>("DescribeSandboxInstanceList", {
      InstanceIds: [instanceId],
    });
    return page.InstanceSet?.[0]?.Status ?? null;
  }

  private async waitRunning(instanceId: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw new Error("aborted while waiting for the AGS instance to run");
      const status = await this.status(instanceId);
      if (status === "RUNNING") return;
      if (status === null || ["FAILED", "STOPPED", "STOP_FAILED"].includes(status)) {
        throw new Error(`AGS instance ${instanceId} is ${status ?? "gone"}`);
      }
      await new Promise((r) => setTimeout(r, this.healthIntervalMs));
    }
  }

  private async waitHealthy(instanceId: string, url: string, signal?: AbortSignal): Promise<void> {
    const headers = await this.accessHeaders(instanceId);
    for (;;) {
      if (signal?.aborted) throw new Error("aborted while waiting for the runtime health check");
      if (await this.probe(url, headers, signal)) return;
      await new Promise((r) => setTimeout(r, this.healthIntervalMs));
    }
  }
}

/**
 * CreateSandboxTool request for the environment's template. Run once per
 * environment by ops (it creates billable resources only when instances start).
 */
export function buildAgsToolSpec(options: {
  toolName: string;
  image: string;
  imageRegistryType: "enterprise" | "personal";
  port: number;
  healthPath: string;
  command?: string[];
  /** COS bucket (or CFS) holding workspaces, mounted at /workspace. */
  workspaceStorage: { cos: { bucketName: string; bucketPath: string; endpoint?: string } } | { cfs: { fileSystemId: string; path: string } };
  network: { mode: "PUBLIC" } | { mode: "VPC"; subnetIds: string[]; securityGroupIds: string[] };
  defaultTimeout?: string;
}): Record<string, unknown> {
  const storageSource =
    "cos" in options.workspaceStorage
      ? { Cos: { BucketName: options.workspaceStorage.cos.bucketName, BucketPath: options.workspaceStorage.cos.bucketPath, Endpoint: options.workspaceStorage.cos.endpoint } }
      : { Cfs: { FileSystemId: options.workspaceStorage.cfs.fileSystemId, Path: options.workspaceStorage.cfs.path } };
  return {
    ToolName: options.toolName,
    ToolType: "custom",
    Description: "InnoScale OpenCode runtime (general 4C/8Gi/10Gi)",
    DefaultTimeout: options.defaultTimeout ?? "24h",
    NetworkConfiguration:
      options.network.mode === "VPC"
        ? { NetworkMode: "VPC", VpcConfig: { SubnetIds: options.network.subnetIds, SecurityGroupIds: options.network.securityGroupIds } }
        : { NetworkMode: "PUBLIC" },
    StorageMounts: [{ Name: "workspace", MountPath: "/workspace", ReadOnly: false, StorageSource: storageSource }],
    CustomConfiguration: {
      Image: options.image,
      ImageRegistryType: options.imageRegistryType,
      ...(options.command ? { Command: options.command } : {}),
      Ports: [{ Name: "runtime", Port: options.port, Protocol: "TCP" }],
      Resources: { CPU: "4", Memory: "8Gi", Storage: "10Gi" },
      Probe: {
        HttpGet: { Path: options.healthPath, Port: options.port, Scheme: "HTTP" },
        ReadyTimeoutMs: 60_000,
        ProbePeriodMs: 1_000,
        FailureThreshold: 3,
      },
      // Sandbox 需求 §7 / §10.6: never privileged.
      SecurityContext: { Privileged: false },
    },
  };
}

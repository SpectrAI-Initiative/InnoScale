import { SandboxConfigError, SandboxPausedQuotaError, SandboxProviderError, SandboxSnapshotQuotaError } from "../errors";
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
export type AgsStorage = { cos: { bucketName: string; bucketPath: string; endpoint?: string } } | { cfs: { fileSystemId: string; path: string } };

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
  /** Optional full mount definitions, needed when restoring from a snapshot. */
  workspaceStorage?: AgsStorage;
  dataStorage?: AgsStorage;
  /** Control-plane environment owning instances/snapshots when several envs share one AGS account. */
  controlPlane?: string;
  /** Account-wide AGS snapshot cap used for proactive/reactive LRU eviction (default 10). */
  maxSnapshots?: number;
  /** Account-wide AGS paused instance cap used for proactive/reactive LRU eviction (default 10; 0 disables pausing). */
  maxPaused?: number;
}

export interface AgsLogger {
  warn(message: string, detail?: Record<string, unknown>): void;
  error(message: string, detail?: Record<string, unknown>): void;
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
  fetchImpl?: typeof fetch;
  healthIntervalMs?: number;
  snapshotPollIntervalMs?: number;
  now?: () => number;
  logger?: AgsLogger;
  /**
   * Makes the session's directory exist in the workspace bucket before an
   * instance mounts it. AGS mounts a COS SubPath only if the prefix exists;
   * otherwise /workspace is silently missing in the sandbox (measured on AGS,
   * 2026-12-10). Given the object key of an empty marker to write.
   */
  prepareWorkspace?: (bucketName: string, markerKey: string) => Promise<void>;
}

interface AgsInstance {
  InstanceId: string;
  Status: string;
  CreateTime?: string;
  Metadata?: Array<{ Name?: string; Value?: string }>;
}

interface AgsSnapshotSummary {
  SnapshotId?: string;
  SnapshotName?: string;
  Status?: string;
  CreateTime?: string;
}

const SANDBOX_ID_KEY = "innoscale-sandbox-id";
const CONTROL_PLANE_KEY = "innoscale-control-plane";
const AGS_SNAPSHOT_PREFIX = "innoscale-";
const DEFAULT_MAX_SNAPSHOTS = 10;
const DEFAULT_MAX_PAUSED = 10;
/** Refresh tokens this long before AGS says they expire. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const defaultLogger: AgsLogger = {
  warn: (message, detail) => console.warn(message, detail ?? ""),
  error: (message, detail) => console.error(message, detail ?? ""),
};

function isNotFoundError(error: unknown): boolean {
  return error instanceof TencentApiError && /NotFound|NotExist/i.test(error.code);
}

function isSnapshotQuotaError(error: unknown): boolean {
  if (!(error instanceof TencentApiError)) return false;
  return (
    /LimitExceeded\.SandboxSnapshot|LimitExceeded.*Snapshot/i.test(error.code) ||
    error.message.includes("LimitExceeded.SandboxSnapshot")
  );
}

function isPausedQuotaError(error: unknown): boolean {
  if (!(error instanceof TencentApiError)) return false;
  return (
    /LimitExceeded\.PausedInstance|LimitExceeded.*Paused/i.test(error.code) ||
    error.message.includes("LimitExceeded.PausedInstance")
  );
}

function createdAtMs(createTime?: string): number {
  if (!createTime) return 0;
  const ms = Date.parse(createTime);
  return Number.isFinite(ms) ? ms : 0;
}

function snapshotCreatedMs(item: AgsSnapshotSummary): number {
  const ms = createdAtMs(item.CreateTime);
  if (ms > 0) return ms;
  const suffix = /-(\d{10,})$/.exec(item.SnapshotName ?? "");
  if (suffix) return Number(suffix[1]);
  return 0;
}

const CONNECT_COMPRESSED_FLAG = 0x01;
const CONNECT_END_STREAM_FLAG = 0x02;

function storageSourceFor(storage: AgsStorage) {
  return "cos" in storage
    ? { Cos: { BucketName: storage.cos.bucketName, BucketPath: storage.cos.bucketPath, Endpoint: storage.cos.endpoint } }
    : { Cfs: { FileSystemId: storage.cfs.fileSystemId, Path: storage.cfs.path } };
}

function encodeConnectEnvelope(data: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt8(0, 0);
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

async function* readConnectFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ flags: number; payload: Buffer }> {
  const reader = body.getReader();
  let buffer = Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value?.length) buffer = Buffer.concat([buffer, Buffer.from(value)]);
      while (buffer.length >= 5) {
        const flags = buffer.readUInt8(0);
        const size = buffer.readUInt32BE(1);
        if (buffer.length < 5 + size) break;
        const payload = buffer.subarray(5, 5 + size);
        buffer = buffer.subarray(5 + size);
        yield { flags, payload };
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  if (buffer.length) throw new Error("envd Connect stream ended with a partial frame");
}

function raiseConnectEndStream(payload: Buffer): void {
  if (!payload.length) return;
  try {
    const parsed = JSON.parse(payload.toString("utf8")) as { error?: { code?: string; message?: string } };
    if (parsed.error) {
      throw new SandboxProviderError(`envd stream error: ${parsed.error.code ?? ""} ${parsed.error.message ?? ""}`.trim());
    }
  } catch (error) {
    if (error instanceof SandboxProviderError) throw error;
    // A non-JSON trailer is not an error by itself.
  }
}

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
  /** envd exec for checkpoints; restore uses an AGS snapshot captured at checkpoint time. */
  readonly supportsRestore = true;
  private readonly config: AgsProviderConfig;
  private readonly client: AgsApi;
  private readonly probe: NonNullable<AgsProviderOptions["probe"]>;
  private readonly fetchImpl: typeof fetch;
  private readonly healthIntervalMs: number;
  private readonly snapshotPollIntervalMs: number;
  private readonly now: () => number;
  private readonly log: AgsLogger;
  private readonly prepareWorkspace?: AgsProviderOptions["prepareWorkspace"];
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly envdTokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly envdReady = new Set<string>();
  private readonly ports = new Map<string, number>();

  constructor(options: AgsProviderOptions) {
    this.config = options.config;
    this.client =
      options.client ??
      new TencentApiClient({ credentials: options.credentials, service: "ags", version: "2025-09-20", region: options.config.region });
    this.probe = options.probe ?? probeWithHeaders;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.healthIntervalMs = options.healthIntervalMs ?? 1000;
    this.snapshotPollIntervalMs = options.snapshotPollIntervalMs ?? 1000;
    this.now = options.now ?? Date.now;
    this.log = options.logger ?? defaultLogger;
    this.prepareWorkspace = options.prepareWorkspace;
  }

  /** Writes `<bucketPath>/<subPath>/.keep` for a COS workspace mount; see prepareWorkspace. */
  private async ensureWorkspaceDirectory(subPath: string): Promise<void> {
    const storage = this.config.workspaceStorage;
    if (!storage || !("cos" in storage)) return;
    if (!this.prepareWorkspace) {
      throw new SandboxConfigError(
        "A COS workspace mount needs prepareWorkspace (COS credentials) so the session's directory exists before the sandbox mounts it",
      );
    }
    const key = [storage.cos.bucketPath, subPath, ".keep"]
      .map((part) => part.replace(/^\/+|\/+$/g, ""))
      .filter(Boolean)
      .join("/");
    try {
      await this.prepareWorkspace(storage.cos.bucketName, key);
    } catch (error) {
      throw new SandboxProviderError(
        `Could not create the workspace directory ${key} in ${storage.cos.bucketName}: ${error instanceof Error ? error.message : error}`,
        error,
      );
    }
  }

  private snapshotPrefix(): string {
    if (!this.config.controlPlane) return AGS_SNAPSHOT_PREFIX;
    const normalized = this.config.controlPlane
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return normalized ? `${AGS_SNAPSHOT_PREFIX}${normalized}-` : AGS_SNAPSHOT_PREFIX;
  }

  private belongsToControlPlane(instance: AgsInstance): boolean {
    if (!this.config.controlPlane) return true;
    const envTag = instance.Metadata?.find((m) => m.Name === CONTROL_PLANE_KEY)?.Value;
    return envTag === this.config.controlPlane;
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
        // AGS MountOptions.SubPath is relative to the mount root; a leading / is rejected.
        return `${to.replace(/\/+$/, "")}${rest}`.replace(/^\/+/, "") || ".";
      }
    }
    throw new SandboxConfigError(`Workspace path "${workspacePath}" is outside SANDBOX_AGS_PATH_MAP; refusing to mount it`);
  }

  endpointFor(instanceId: string, port: number): string {
    return `https://${port}-${instanceId}.${this.config.domain}`;
  }

  async create(input: ProviderCreateInput, signal?: AbortSignal): Promise<ProviderInstance> {
    const restore = input.restoreState as { kind?: string; snapshotId?: string } | undefined;
    if (restore?.kind === "ags-snapshot" && restore.snapshotId) {
      return this.createFromSnapshot(input, restore.snapshotId, signal);
    }
    if (input.initialState) {
      // Needs exec/file upload through envd before the runtime starts; not wired yet.
      throw new SandboxProviderError("Restoring runtime state is not supported on AGS yet");
    }
    let instanceId: string | null = null;
    const subPath = this.subPathFor(input.workspacePath);
    await this.ensureWorkspaceDirectory(subPath);
    try {
      const started = await this.api<{ Instance?: AgsInstance }>("StartSandboxInstance", {
        ToolName: this.config.toolName,
        Timeout: this.config.instanceTimeout,
        // Idempotent per sandbox: a retried ensure cannot start a second instance.
        ClientToken: input.sandboxId.slice(0, 64),
        AuthMode: "TOKEN",
        ...(this.config.workspaceStorage
          ? { MountOptions: [{ Name: this.config.workspaceMount, SubPath: subPath }] }
          : {}),
        Metadata: [
          { Name: SANDBOX_ID_KEY, Value: input.sandboxId },
          ...(this.config.controlPlane ? [{ Name: CONTROL_PLANE_KEY, Value: this.config.controlPlane }] : []),
          { Name: "innoscale-user", Value: input.userId },
          { Name: "innoscale-session", Value: input.sessionId },
          { Name: "innoscale-pin", Value: input.runtime.pinId ?? "unknown" },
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

  /**
   * Start from an AGS snapshot captured by {@link snapshotState}. AGS forbids
   * ToolName together with SnapshotId; per-instance env is re-applied so a new
   * Relay token / sandbox id can replace the one frozen in the snapshot.
   */
  private async createFromSnapshot(
    input: ProviderCreateInput,
    snapshotId: string,
    signal?: AbortSignal,
  ): Promise<ProviderInstance> {
    let instanceId: string | null = null;
    const subPath = this.subPathFor(input.workspacePath);
    await this.ensureWorkspaceDirectory(subPath);
    try {
      const started = await this.api<{ Instance?: AgsInstance }>("StartSandboxInstance", {
        SnapshotId: snapshotId,
        Timeout: this.config.instanceTimeout,
        // Its own token: a fresh create that follows a failed restore must not be deduplicated into this one.
        ClientToken: `${input.sandboxId}-r`.slice(0, 64),
        AuthMode: "TOKEN",
        ...(this.config.workspaceStorage
          ? {
              StorageMounts: [
                { Name: this.config.workspaceMount, MountPath: "/workspace", ReadOnly: false, StorageSource: storageSourceFor(this.config.workspaceStorage) },
                ...(this.config.dataStorage
                  ? [{ Name: "data", MountPath: "/data/opencode", ReadOnly: false, StorageSource: storageSourceFor(this.config.dataStorage) }]
                  : []),
              ],
              MountOptions: [{ Name: this.config.workspaceMount, SubPath: subPath }],
            }
          : {}),
        Metadata: [
          { Name: SANDBOX_ID_KEY, Value: input.sandboxId },
          ...(this.config.controlPlane ? [{ Name: CONTROL_PLANE_KEY, Value: this.config.controlPlane }] : []),
          { Name: "innoscale-user", Value: input.userId },
          { Name: "innoscale-session", Value: input.sessionId },
          { Name: "innoscale-pin", Value: input.runtime.pinId ?? "unknown" },
        ],
        CustomConfiguration: {
          Env: [
            { Name: "INNOSCALE_SANDBOX_ID", Value: input.sandboxId },
            ...Object.entries(input.env)
              .filter(([Name]) => Name !== "INNOSCALE_SANDBOX_ID")
              .map(([Name, Value]) => ({ Name, Value })),
          ],
        },
      });
      instanceId = started.Instance?.InstanceId ?? null;
      if (!instanceId) throw new Error("StartSandboxInstance from snapshot returned no instance");
      this.ports.set(instanceId, input.runtime.port);
      await this.waitRunning(instanceId, signal);
      const endpoint = this.endpointFor(instanceId, input.runtime.port);
      await this.waitHealthy(instanceId, `${endpoint}${input.runtime.healthPath}`, signal);
      // The restored disk is now the live instance; the snapshot is no longer needed.
      await this.api("DeleteSandboxSnapshot", { SnapshotId: snapshotId }).catch(() => undefined);
      return { providerRef: instanceId, endpoint };
    } catch (error) {
      if (instanceId) await this.destroy(instanceId).catch(() => undefined);
      if (error instanceof SandboxConfigError || error instanceof SandboxProviderError) throw error;
      throw new SandboxProviderError(error instanceof Error ? error.message : String(error), error);
    }
  }

  /** Delete the AGS snapshot of a checkpoint that a newer one replaced or whose session closed. */
  async dropState(state: unknown): Promise<void> {
    const snapshot = state as { kind?: string; snapshotId?: string } | null;
    if (snapshot?.kind !== "ags-snapshot" || !snapshot.snapshotId) return;
    try {
      await this.api("DeleteSandboxSnapshot", { SnapshotId: snapshot.snapshotId });
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw error;
    }
  }

  private async listOwnedSnapshots(): Promise<AgsSnapshotSummary[]> {
    const page = await this.api<{ SnapshotSet?: AgsSnapshotSummary[] }>("DescribeSandboxSnapshotList", {
      Limit: 100,
    });
    const prefix = this.snapshotPrefix();
    return (page.SnapshotSet ?? []).filter(
      (item) =>
        Boolean(item.SnapshotId) &&
        (item.SnapshotName ?? "").startsWith(prefix) &&
        item.Status !== "DELETED" &&
        item.Status !== "DELETING",
    );
  }

  /**
   * Keep at most `keepAtMost` InnoScale-owned snapshots (or delete at least
   * `minEvict` oldest ones when reactive quota recovery runs). Snapshots not
   * prefixed with `innoscale-` are never touched.
   */
  private async evictOldestSnapshots(keepAtMost: number, minEvict = 0): Promise<number> {
    const mine = await this.listOwnedSnapshots();
    const toEvict = Math.min(mine.length, Math.max(mine.length - Math.max(0, keepAtMost), minEvict));
    if (toEvict <= 0) return 0;

    mine.sort((a, b) => {
      const diff = snapshotCreatedMs(a) - snapshotCreatedMs(b);
      if (diff !== 0) return diff;
      return `${a.SnapshotName ?? ""}:${a.SnapshotId ?? ""}`.localeCompare(
        `${b.SnapshotName ?? ""}:${b.SnapshotId ?? ""}`,
      );
    });

    let evicted = 0;
    for (const target of mine.slice(0, toEvict)) {
      const snapshotId = target.SnapshotId!;
      try {
        await this.api("DeleteSandboxSnapshot", { SnapshotId: snapshotId });
        evicted += 1;
        this.log.warn("[ags-snapshot] evicted oldest InnoScale snapshot to preserve AGS quota", {
          snapshotId,
          snapshotName: target.SnapshotName,
          createTime: target.CreateTime,
          ownedBefore: mine.length,
          keepAtMost,
        });
      } catch (error) {
        if (isNotFoundError(error)) {
          evicted += 1;
          continue;
        }
        this.log.warn("[ags-snapshot] failed to evict oldest InnoScale snapshot", {
          snapshotId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return evicted;
  }

  /** Create an AGS snapshot of the running instance for restore, evicting oldest LRU snapshots when near/at quota. */
  async snapshotState(providerRef: string): Promise<{ kind: "ags-snapshot"; snapshotId: string }> {
    const maxSnapshots = Math.max(1, this.config.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS);
    await this.evictOldestSnapshots(maxSnapshots - 1).catch((error: unknown) => {
      this.log.warn("[ags-snapshot] proactive snapshot trim failed; continuing to create", {
        providerRef,
        message: error instanceof Error ? error.message : String(error),
      });
    });

    const createOnce = () =>
      this.api<{ Snapshot?: { SnapshotId?: string; Status?: string } }>("CreateSandboxSnapshot", {
        InstanceId: providerRef,
        SnapshotName: `${this.snapshotPrefix()}${providerRef.slice(0, 24)}-${this.now()}`,
        Memory: false,
      });

    let created: { Snapshot?: { SnapshotId?: string; Status?: string } };
    try {
      created = await createOnce();
    } catch (error) {
      if (!isSnapshotQuotaError(error)) throw error;
      this.log.error(
        "[ags-snapshot] AGS snapshot quota exceeded (LimitExceeded.SandboxSnapshot); attempting LRU eviction and retry",
        {
          providerRef,
          code: error instanceof TencentApiError ? error.code : undefined,
          maxSnapshots,
        },
      );
      const evicted = await this.evictOldestSnapshots(maxSnapshots - 1, 1).catch(() => 0);
      if (evicted <= 0) {
        this.log.error("[ags-snapshot] no reclaimable InnoScale snapshots could be evicted after LimitExceeded.SandboxSnapshot", {
          providerRef,
          maxSnapshots,
        });
        throw new SandboxSnapshotQuotaError(undefined, error);
      }
      try {
        created = await createOnce();
      } catch (retryError) {
        if (isSnapshotQuotaError(retryError)) {
          this.log.error("[ags-snapshot] AGS snapshot quota remains exhausted after LRU eviction", {
            providerRef,
            evicted,
            code: retryError instanceof TencentApiError ? retryError.code : undefined,
          });
          throw new SandboxSnapshotQuotaError(undefined, retryError);
        }
        throw retryError;
      }
    }

    const snapshotId = created.Snapshot?.SnapshotId;
    if (!snapshotId) throw new SandboxProviderError("CreateSandboxSnapshot returned no SnapshotId");
    for (let i = 0; i < 300; i++) {
      const page = await this.api<{ SnapshotSet?: Array<{ SnapshotId?: string; Status?: string }> }>(
        "DescribeSandboxSnapshotList",
        { SnapshotIds: [snapshotId] },
      );
      const status = page.SnapshotSet?.[0]?.Status;
      if (status === "ACTIVE") return { kind: "ags-snapshot", snapshotId };
      if (status === "FAILED" || status === "ERROR" || status === "DELETED") {
        throw new SandboxProviderError(`AGS snapshot ${snapshotId} is ${status}`);
      }
      await new Promise((r) => setTimeout(r, this.snapshotPollIntervalMs));
    }
    throw new SandboxProviderError(`AGS snapshot ${snapshotId} did not become ACTIVE`);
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
        const sandboxId = instance.Metadata?.find((m) => m.Name === SANDBOX_ID_KEY)?.Value ?? null;
        // Instances without our metadata or belonging to another control plane must never be touched.
        if (!sandboxId || !this.belongsToControlPlane(instance)) continue;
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

  private async listOwnedPausedInstances(): Promise<AgsInstance[]> {
    const out: AgsInstance[] = [];
    let nextToken: string | undefined;
    do {
      const page = await this.api<{ InstanceSet?: AgsInstance[]; NextToken?: string }>("DescribeSandboxInstanceList", {
        MaxResults: 100,
        ...(nextToken ? { NextToken: nextToken } : {}),
      });
      for (const instance of page.InstanceSet ?? []) {
        if (instance.Status !== "PAUSED") continue;
        const sandboxId = instance.Metadata?.find((m) => m.Name === SANDBOX_ID_KEY)?.Value ?? null;
        if (!sandboxId || !this.belongsToControlPlane(instance)) continue;
        out.push(instance);
      }
      nextToken = page.NextToken || undefined;
    } while (nextToken);
    return out;
  }

  /**
   * Stop oldest InnoScale-owned PAUSED instances so the account stays below
   * Tencent AGS's 20-paused-instance limit. Foreign instances are never touched.
   */
  private async evictOldestPausedInstances(keepAtMost: number, minEvict = 0): Promise<number> {
    const mine = await this.listOwnedPausedInstances();
    const toEvict = Math.min(mine.length, Math.max(mine.length - Math.max(0, keepAtMost), minEvict));
    if (toEvict <= 0) return 0;

    mine.sort((a, b) => {
      const diff = createdAtMs(a.CreateTime) - createdAtMs(b.CreateTime);
      if (diff !== 0) return diff;
      return a.InstanceId.localeCompare(b.InstanceId);
    });

    let evicted = 0;
    for (const target of mine.slice(0, toEvict)) {
      try {
        await this.api("StopSandboxInstance", { InstanceId: target.InstanceId });
        this.tokens.delete(target.InstanceId);
        evicted += 1;
        this.log.warn("[ags-paused] evicted oldest InnoScale paused instance to preserve AGS quota", {
          instanceId: target.InstanceId,
          createTime: target.CreateTime,
          ownedBefore: mine.length,
          keepAtMost,
        });
      } catch (error) {
        if (isNotFoundError(error)) {
          this.tokens.delete(target.InstanceId);
          evicted += 1;
          continue;
        }
        this.log.warn("[ags-paused] failed to evict oldest InnoScale paused instance", {
          instanceId: target.InstanceId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return evicted;
  }

  async pause(providerRef: string): Promise<void> {
    const maxPaused = this.config.maxPaused ?? DEFAULT_MAX_PAUSED;
    if (maxPaused <= 0) {
      throw new SandboxPausedQuotaError("AGS pausing is disabled (SANDBOX_AGS_MAX_PAUSED=0)");
    }
    await this.evictOldestPausedInstances(maxPaused - 1).catch((error: unknown) => {
      this.log.warn("[ags-paused] proactive paused trim failed; continuing to pause", {
        providerRef,
        message: error instanceof Error ? error.message : String(error),
      });
    });

    const pauseOnce = () =>
      // Disk-only pause: memory pauses are costlier and the runtime restarts cleanly.
      this.api("PauseSandboxInstance", { InstanceId: providerRef, Memory: false });

    try {
      await pauseOnce();
    } catch (error) {
      if (!isPausedQuotaError(error)) throw error;
      this.log.error(
        "[ags-paused] AGS paused instance quota exceeded (LimitExceeded.PausedInstance); attempting LRU eviction and retry",
        {
          providerRef,
          code: error instanceof TencentApiError ? error.code : undefined,
          maxPaused,
        },
      );
      const evicted = await this.evictOldestPausedInstances(maxPaused - 1, 1).catch(() => 0);
      if (evicted <= 0) {
        this.log.error("[ags-paused] no reclaimable InnoScale paused instances could be stopped after LimitExceeded.PausedInstance", {
          providerRef,
          maxPaused,
        });
        throw new SandboxPausedQuotaError(undefined, error);
      }
      try {
        await pauseOnce();
      } catch (retryError) {
        if (isPausedQuotaError(retryError)) {
          this.log.error("[ags-paused] AGS paused instance quota remains exhausted after LRU eviction", {
            providerRef,
            evicted,
            code: retryError instanceof TencentApiError ? retryError.code : undefined,
          });
          throw new SandboxPausedQuotaError(undefined, retryError);
        }
        throw retryError;
      }
    } finally {
      this.tokens.delete(providerRef);
    }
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
    // Token is accepted on every port. TrafficToken only passed on runtime
    // ports for PUBLIC-network tools: a VPC tool's runtime port answers it with
    // 401 AUTHENTICATION_FAILED (verified 2026-12-10), and envd always needs Token.
    const token = result.Token || result.TrafficToken;
    if (!token) throw new SandboxProviderError("AcquireSandboxInstanceToken returned no token");
    const expiresAt = result.ExpiresAt ? Date.parse(result.ExpiresAt) : this.now() + 30 * 60 * 1000;
    this.tokens.set(providerRef, { token, expiresAt });
    return { "X-Access-Token": token };
  }

  /**
   * Run a command through envd's Connect RPC process API (port 49983).
   * AGS has no Docker-style exec; envd is the only way to checkpoint/restore.
   */
  async exec(
    providerRef: string,
    command: string[],
    options: { input?: Buffer; timeoutMs?: number } = {},
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
    if (!command.length) throw new SandboxProviderError("ags exec needs a command");
    if (options.input?.length) throw new SandboxProviderError("ags exec does not support stdin yet");
    const token = await this.envdToken(providerRef);
    await this.initEnvd(providerRef, token);

    const payload = {
      process: { cmd: command[0], args: command.slice(1), envs: {} },
      stdin: false,
    };
    const body = encodeConnectEnvelope(Buffer.from(JSON.stringify(payload), "utf8"));
    const headers: Record<string, string> = {
      "Content-Type": "application/connect+json",
      "Connect-Protocol-Version": "1",
      "Connect-Content-Encoding": "identity",
      "X-Access-Token": token,
    };
    const timeoutMs = options.timeoutMs ?? 60_000;
    if (timeoutMs > 0) headers["Connect-Timeout-Ms"] = String(Math.trunc(timeoutMs));

    const response = await this.fetchImpl(`${this.envdBase(providerRef)}/process.Process/Start`, {
      method: "POST",
      headers,
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(timeoutMs + 5_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new SandboxProviderError(`ags exec failed: HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
    }
    if (!response.body) throw new SandboxProviderError("ags exec returned no stream");

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let exitCode: number | null = null;
    for await (const { flags, payload: frame } of readConnectFrames(response.body)) {
      if (flags & CONNECT_COMPRESSED_FLAG) throw new SandboxProviderError("ags exec returned a compressed frame");
      if (flags & CONNECT_END_STREAM_FLAG) {
        raiseConnectEndStream(frame);
        break;
      }
      const event = (JSON.parse(frame.toString("utf8")) as { event?: Record<string, unknown> }).event ?? {};
      const data = (event.data ?? {}) as { stdout?: string; stderr?: string };
      if (data.stdout) stdout.push(Buffer.from(data.stdout, "base64"));
      if (data.stderr) stderr.push(Buffer.from(data.stderr, "base64"));
      const end = event.end as { exitCode?: number; exit_code?: number; status?: string; error?: string } | undefined;
      if (end) {
        if (end.exitCode !== undefined) exitCode = Number(end.exitCode);
        else if (end.exit_code !== undefined) exitCode = Number(end.exit_code);
        else if (typeof end.status === "string" && /exit(?:ed)?(?:\s+status)?\s+(-?\d+)/i.test(end.status)) {
          exitCode = Number(/exit(?:ed)?(?:\s+status)?\s+(-?\d+)/i.exec(end.status)![1]);
        } else if (end.error) throw new SandboxProviderError(`ags exec failed: ${end.error}`);
        else exitCode = 0;
      }
    }
    if (exitCode === null) throw new SandboxProviderError("ags exec stream ended without an exit code");
    return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8"), exitCode };
  }

  private envdBase(providerRef: string): string {
    return `https://49983-${providerRef}.${this.config.domain}`;
  }

  private async envdToken(providerRef: string): Promise<string> {
    const cached = this.envdTokens.get(providerRef);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) return cached.token;
    const result = await this.api<{ Token?: string; ExpiresAt?: string }>("AcquireSandboxInstanceToken", {
      InstanceId: providerRef,
    });
    if (!result.Token) throw new SandboxProviderError("AcquireSandboxInstanceToken returned no envd Token");
    const expiresAt = result.ExpiresAt ? Date.parse(result.ExpiresAt) : this.now() + 30 * 60 * 1000;
    this.envdTokens.set(providerRef, { token: result.Token, expiresAt });
    return result.Token;
  }

  private async initEnvd(providerRef: string, token: string): Promise<void> {
    if (this.envdReady.has(providerRef)) return;
    const body = JSON.stringify({ accessToken: token, defaultUser: "opencode", defaultWorkdir: "/workspace" });
    const attempts: Array<Record<string, string>> = [
      { "Content-Type": "application/json", "X-Access-Token": token },
      { "Content-Type": "application/json" },
    ];
    for (const headers of attempts) {
      const response = await this.fetchImpl(`${this.envdBase(providerRef)}/init`, { method: "POST", headers, body });
      if (response.ok) {
        this.envdReady.add(providerRef);
        return;
      }
      // 401 before the first init is expected to disappear on the second try;
      // any other status is a real failure.
      if (response.status !== 401) {
        const detail = await response.text().catch(() => "");
        throw new SandboxProviderError(`ags envd init failed: HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
      }
    }
    throw new SandboxProviderError("ags envd init failed: 401 after retry");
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
  imageRegistryType: "enterprise" | "personal" | "custom";
  port: number;
  healthPath: string;
  /** Required by AGS for custom tools; must start envd in the background and the runtime in the foreground. */
  command: string[];
  /** Arguments for `command`. The OpenCode image uses `["--", "/usr/local/bin/innoscale-opencode-entrypoint"]`. */
  args?: string[];
  /** Static env for every sandbox from this tool (Relay URL, ticket public key, INNOSCALE_ENVD=on, …). */
  env?: Record<string, string>;
  /** AGS envd management port; the probe must hit this, not the runtime port. */
  probePort?: number;
  /** Probe path on the envd port. */
  probePath?: string;
  /** AGS defaults to true; the OpenCode image runs unprivileged. */
  privileged?: boolean;
  /** Required when pulling from CCR/TCR. */
  roleArn?: string;
  /** COS bucket (or CFS) holding workspaces, mounted at /workspace. */
  workspaceStorage: { cos: { bucketName: string; bucketPath: string; endpoint?: string } } | { cfs: { fileSystemId: string; path: string } };
  /** Optional L2 data directory, mounted at /data/opencode. */
  dataStorage?: { cos: { bucketName: string; bucketPath: string; endpoint?: string } } | { cfs: { fileSystemId: string; path: string } };
  network: { mode: "PUBLIC" } | { mode: "VPC"; subnetIds: string[]; securityGroupIds: string[] };
  defaultTimeout?: string;
}): Record<string, unknown> {
  if (options.dataStorage && "cos" in options.dataStorage) {
    // See dataStorageOrNone in ../config.ts: SQLite under /data/opencode cannot chmod on COS.
    throw new SandboxConfigError("The data directory (/data/opencode) cannot be a COS mount: OpenCode's SQLite fails with EPERM; use CFS or none");
  }
  const storageSource = (storage: typeof options.workspaceStorage) =>
    "cos" in storage
      ? { Cos: { BucketName: storage.cos.bucketName, BucketPath: storage.cos.bucketPath, Endpoint: storage.cos.endpoint } }
      : { Cfs: { FileSystemId: storage.cfs.fileSystemId, Path: storage.cfs.path } };
  const mounts = [
    { Name: "workspace", MountPath: "/workspace", ReadOnly: false, StorageSource: storageSource(options.workspaceStorage) },
    ...(options.dataStorage
      ? [{ Name: "data", MountPath: "/data/opencode", ReadOnly: false, StorageSource: storageSource(options.dataStorage) }]
      : []),
  ];
  const probePort = options.probePort ?? 49983;
  return {
    ToolName: options.toolName,
    ToolType: "custom",
    Description: "InnoScale OpenCode runtime (general 4C/8Gi/10Gi)",
    DefaultTimeout: options.defaultTimeout ?? "24h",
    ...(options.roleArn ? { RoleArn: options.roleArn } : {}),
    NetworkConfiguration:
      options.network.mode === "VPC"
        ? { NetworkMode: "VPC", VpcConfig: { SubnetIds: options.network.subnetIds, SecurityGroupIds: options.network.securityGroupIds } }
        : { NetworkMode: "PUBLIC" },
    StorageMounts: mounts,
    CustomConfiguration: {
      Image: options.image,
      ImageRegistryType: options.imageRegistryType,
      Command: options.command,
      Args: options.args ?? [],
      ...(options.env && Object.keys(options.env).length
        ? { Env: Object.entries(options.env).map(([Name, Value]) => ({ Name, Value })) }
        : {}),
      Ports: [
        { Name: "runtime", Port: options.port, Protocol: "TCP" },
        ...(probePort !== options.port ? [{ Name: "probe", Port: probePort, Protocol: "TCP" }] : []),
      ],
      Resources: { CPU: "4", Memory: "8Gi", Storage: "10Gi" },
      Probe: {
        HttpGet: { Path: options.probePath ?? options.healthPath, Port: probePort, Scheme: "HTTP" },
        // AGS limits: ReadyTimeoutMs <= 30000, ProbeTimeoutMs >= 100, SuccessThreshold must be 1.
        // AGS fails the start after FailureThreshold consecutive failed probes, whatever
        // ReadyTimeoutMs says: 3 x 1s gave up after ~4s, before OpenCode 2.4.3 (VPC, COS
        // workspace mount) answered at ~9s, and envd only starts once it has. So the
        // threshold covers the whole ready window.
        ReadyTimeoutMs: 30_000,
        ProbeTimeoutMs: 1_000,
        ProbePeriodMs: 1_000,
        FailureThreshold: 30,
        SuccessThreshold: 1,
      },
      // Sandbox 需求 §7 / §10.6: never privileged unless the operator explicitly opts in.
      SecurityContext: { Privileged: options.privileged ?? false },
    },
  };
}

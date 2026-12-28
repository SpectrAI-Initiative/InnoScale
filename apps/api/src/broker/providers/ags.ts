import { readControlPlaneEnv } from "../../../../../src/lib/control-plane-env";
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
 * Exec runs through envd's Connect process API on the management port; it has
 * no stdin, so anything it carries in travels as an argv entry.
 */
export type AgsStorage = { cos: { bucketName: string; bucketPath: string; endpoint?: string } } | { cfs: { fileSystemId: string; path: string } };

export interface AgsProviderConfig {
  region: string;
  /** Sandbox tool (template) name for this environment. */
  toolName: string;
  /** Which control plane owns the instances this provider manages. pre, pre2,
   *  pre3 and prod share one Tencent account, so instances carry this name. */
  controlPlane: string;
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
}

/** Account-wide AGS snapshot cap. CreateSandboxSnapshot fails with LimitExceeded.SandboxSnapshot at this count. */
const AGS_SNAPSHOT_QUOTA = 10;
/** Slots kept free so a create does not land on the cap. */
const AGS_SNAPSHOT_HEADROOM = 2;
const AGS_SNAPSHOT_NAME_PREFIX = "innoscale-";
/** A snapshot younger than this may still be waiting for its manifest to be written. */
const AGS_SNAPSHOT_FRESH_MS = 60_000;
/**
 * Snapshots taken before the quota fix. Maintenance deletes every InnoScale
 * snapshot older than this; later ones stay under the cap of 8.
 * 2026-12-19 00:00 CST.
 */
const AGS_STOCK_SNAPSHOT_BEFORE = Date.parse("2026-12-18T16:00:00.000Z");

interface AgsSnapshot {
  SnapshotId: string;
  SnapshotName?: string;
  Status?: string;
  CreateTime?: string;
}

/** The one API method the provider needs; injectable for tests. */
export interface AgsApi {
  call(action: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface AgsProviderOptions {
  config: AgsProviderConfig;
  controlPlane?: string;
  credentials: TencentCredentials;
  client?: AgsApi;
  probe?: (url: string, headers: Record<string, string>, signal?: AbortSignal) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  healthIntervalMs?: number;
  now?: () => number;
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
  ToolId?: string;
  ToolName?: string;
  Metadata?: Array<{ Name?: string; Value?: string }>;
}

// Older control planes destroy any unknown instance bearing the v1 key.
// Never dual-write it, even during a rolling upgrade.
const SANDBOX_ID_KEY = "innoscale-sandbox-v2";
const LEGACY_ID_KEY = "innoscale-sandbox-id";
const PLANE_KEY = "innoscale-control-plane";
const CREATED_KEY = "innoscale-created-ms";
/**
 * Prefix of the per-plane key (`<prefix>-<plane>`) written by the pre2 build
 * that fixed the same cross-plane destruction before PLANE_KEY existed. Read so
 * an upgrade still owns the instances that build left running; never written.
 */
const PER_PLANE_ID_KEY_PREFIX = LEGACY_ID_KEY;
/** Refresh tokens this long before AGS says they expire. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const CONNECT_COMPRESSED_FLAG = 0x01;
const CONNECT_END_STREAM_FLAG = 0x02;

function isSnapshotQuotaError(error: unknown): boolean {
  return error instanceof TencentApiError && error.code === "LimitExceeded.SandboxSnapshot";
}

function isInnoScaleSnapshot(snapshot: AgsSnapshot): boolean {
  return (snapshot.SnapshotName ?? "").startsWith(AGS_SNAPSHOT_NAME_PREFIX);
}

function snapshotTime(snapshot: AgsSnapshot): number {
  const parsed = Date.parse(snapshot.CreateTime ?? "");
  if (!Number.isNaN(parsed)) return parsed;
  const match = /-(\d{13})$/.exec(snapshot.SnapshotName ?? "");
  return match ? Number(match[1]) : 0;
}

export function agsSubPath(pathMap: AgsProviderConfig["pathMap"], workspacePath: string): string {
  const normalized = workspacePath.replace(/\/+$/, "");
  if (!normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw new SandboxConfigError(`Workspace path "${workspacePath}" must be absolute`);
  }
  for (const { from, to } of pathMap) {
    if (normalized === from || normalized.startsWith(`${from}/`)) {
      const rest = normalized.slice(from.length);
      // AGS MountOptions.SubPath is relative to the mount root; a leading / is rejected.
      return `${to.replace(/\/+$/, "")}${rest}`.replace(/^\/+/, "") || ".";
    }
  }
  throw new SandboxConfigError(`Workspace path "${workspacePath}" is outside SANDBOX_AGS_PATH_MAP; refusing to mount it`);
}

export function workspaceObjectKey(bucketPath: string, subPath: string, name: string): string {
  return [bucketPath, subPath, name]
    .map((part) => part.replace(/^\/+|\/+$/g, ""))
    .filter((part) => part && part !== ".")
    .join("/");
}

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
    const response = await fetch(url, {
      headers,
      signal: signal ?? AbortSignal.timeout(5_000),
      redirect: "manual",
    });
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
  private readonly controlPlane: string;
  private readonly client: AgsApi;
  private readonly probe: NonNullable<AgsProviderOptions["probe"]>;
  private readonly fetchImpl: typeof fetch;
  private readonly healthIntervalMs: number;
  private readonly now: () => number;
  private readonly prepareWorkspace?: AgsProviderOptions["prepareWorkspace"];
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly envdTokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly envdReady = new Set<string>();
  private readonly ports = new Map<string, number>();
  /** undefined = not resolved yet, null = resolution failed or tool not found. */
  private toolIdCache: string | null | undefined;

  constructor(options: AgsProviderOptions) {
    this.config = options.config;
    // config.controlPlane comes from CONTROL_PLANE_ENV via readBrokerConfig, the
    // same source readControlPlaneEnv() reads; it is kept in the chain so the
    // broker config stays the single place an environment declares its name.
    this.controlPlane = options.controlPlane ?? options.config.controlPlane ?? readControlPlaneEnv();
    this.client =
      options.client ??
      new TencentApiClient({ credentials: options.credentials, service: "ags", version: "2025-09-20", region: options.config.region });
    this.probe = options.probe ?? probeWithHeaders;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.healthIntervalMs = options.healthIntervalMs ?? 1000;
    this.now = options.now ?? Date.now;
    this.prepareWorkspace = options.prepareWorkspace;
  }

  private metadata(input: ProviderCreateInput) {
    return [
      { Name: SANDBOX_ID_KEY, Value: input.sandboxId },
      { Name: PLANE_KEY, Value: this.controlPlane },
      { Name: CREATED_KEY, Value: String(this.now()) },
      { Name: "innoscale-user", Value: input.userId },
      { Name: "innoscale-session", Value: input.sessionId },
      { Name: "innoscale-pin", Value: input.runtime.pinId ?? "unknown" },
    ];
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
    const key = workspaceObjectKey(storage.cos.bucketPath, subPath, ".keep");
    try {
      await this.prepareWorkspace(storage.cos.bucketName, key);
    } catch (error) {
      throw new SandboxProviderError(
        `Could not create the workspace directory ${key} in ${storage.cos.bucketName}: ${error instanceof Error ? error.message : error}`,
        error,
      );
    }
  }

  /** The per-plane key the pre2 build wrote; read for back-compat, never written. */
  private get perPlaneIdKey(): string {
    return `${PER_PLANE_ID_KEY_PREFIX}-${this.controlPlane}`;
  }

  /**
   * DescribeSandboxInstanceList filters by ToolId, but the tool is configured by
   * name, so resolve it once. A failure here is not fatal: list() then filters
   * by ToolName on the records instead.
   */
  private async resolveToolId(): Promise<string | null> {
    if (this.toolIdCache !== undefined) return this.toolIdCache;
    try {
      const page = await this.api<{ SandboxToolSet?: Array<{ ToolId?: string; ToolName?: string }> }>(
        "DescribeSandboxToolList",
        { Limit: 100 },
      );
      const hit = (page.SandboxToolSet ?? []).find((tool) => tool.ToolName === this.config.toolName);
      this.toolIdCache = hit?.ToolId ?? null;
    } catch {
      this.toolIdCache = null;
    }
    return this.toolIdCache;
  }

  /**
   * Reads this control plane's marker, falling back to the pre-namespacing key so
   * instances created by an older build are still recognised. Safe because the
   * caller has already restricted the list to this environment's own tool.
   */
  private async api<T = Record<string, unknown>>(action: string, params: Record<string, unknown>): Promise<T> {
    return (await this.client.call(action, params)) as T;
  }

  /** Map the stored workspace path to the SubPath inside the tool's workspace mount. */
  subPathFor(workspacePath: string): string {
    return agsSubPath(this.config.pathMap, workspacePath);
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
        Metadata: this.metadata(input),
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
        Metadata: this.metadata(input),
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

  /** Delete the AGS snapshot of a checkpoint that a newer one replaced. */
  async dropState(state: unknown): Promise<void> {
    const snapshot = state as { kind?: string; snapshotId?: string } | null;
    if (snapshot?.kind !== "ags-snapshot" || !snapshot.snapshotId) return;
    await this.deleteSnapshot(snapshot.snapshotId);
  }

  /**
   * Whether a stored restore handle still names a snapshot that can be started
   * from. A snapshot is gone once it was restored from, replaced by a newer
   * checkpoint, or evicted for quota, and a manifest cannot record that.
   */
  async stateAvailable(state: unknown): Promise<boolean> {
    const snapshot = state as { kind?: string; snapshotId?: string } | null;
    if (snapshot?.kind !== "ags-snapshot" || !snapshot.snapshotId) return false;
    const page = await this.api<{ SnapshotSet?: AgsSnapshot[] }>("DescribeSandboxSnapshotList", {
      SnapshotIds: [snapshot.snapshotId],
    });
    return page.SnapshotSet?.some((item) => item.SnapshotId === snapshot.snapshotId && item.Status === "ACTIVE") ?? false;
  }

  /**
   * Drop every InnoScale snapshot left by the old quota bug, then keep the
   * account under the cap. Maintenance runs this so a full quota is cleared
   * before the next release tries to create one.
   */
  async reclaimSnapshots(): Promise<void> {
    // The cutoff is a wall-clock date. A clock that is still behind it would
    // read every snapshot taken today as stock.
    if (this.now() >= AGS_STOCK_SNAPSHOT_BEFORE) {
      const all = await this.listSnapshots();
      for (const snapshot of all) {
        if (!isInnoScaleSnapshot(snapshot) || snapshot.Status === "DELETING" || !snapshot.SnapshotId) continue;
        const at = snapshotTime(snapshot);
        if (at > 0 && at < AGS_STOCK_SNAPSHOT_BEFORE) await this.deleteSnapshot(snapshot.SnapshotId);
      }
    }
    await this.freeSnapshotSlots(AGS_SNAPSHOT_QUOTA - AGS_SNAPSHOT_HEADROOM);
  }

  /**
   * Create an AGS snapshot of the running instance. Never surfaces
   * LimitExceeded.SandboxSnapshot: oldest innoscale snapshots are deleted
   * first, and if the cap is still full the checkpoint continues without one.
   */
  async snapshotState(providerRef: string): Promise<{ kind: "ags-snapshot"; snapshotId: string } | null> {
    const target = AGS_SNAPSHOT_QUOTA - AGS_SNAPSHOT_HEADROOM;
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.freeSnapshotSlots(target, { providerRef, force: attempt > 0 });
      if ((await this.listSnapshots()).length >= AGS_SNAPSHOT_QUOTA) continue;
      try {
        return await this.createSnapshot(providerRef);
      } catch (error) {
        if (!isSnapshotQuotaError(error)) throw error;
      }
    }
    console.warn("[sandbox-broker] skipped an AGS snapshot; the account quota has no free slot");
    return null;
  }

  private async createSnapshot(providerRef: string): Promise<{ kind: "ags-snapshot"; snapshotId: string }> {
    const created = await this.api<{ Snapshot?: { SnapshotId?: string; Status?: string } }>("CreateSandboxSnapshot", {
      InstanceId: providerRef,
      SnapshotName: `${AGS_SNAPSHOT_NAME_PREFIX}${providerRef.slice(0, 24)}-${this.now()}`,
      Memory: false,
    });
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
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new SandboxProviderError(`AGS snapshot ${snapshotId} did not become ACTIVE`);
  }

  /** Delete oldest innoscale snapshots until the account-wide count is at or below `target`. */
  private async freeSnapshotSlots(
    target: number,
    options: { providerRef?: string; force?: boolean } = {},
  ): Promise<void> {
    const all = await this.listSnapshots();
    let used = all.length;
    if (used <= target) return;
    const ownPrefix = options.providerRef
      ? `${AGS_SNAPSHOT_NAME_PREFIX}${options.providerRef.slice(0, 24)}-`
      : null;
    const ordered = all
      .filter((snapshot) => snapshot.SnapshotId && snapshot.Status !== "DELETING" && isInnoScaleSnapshot(snapshot))
      .sort((a, b) => {
        const aOwn = ownPrefix && (a.SnapshotName ?? "").startsWith(ownPrefix) ? 0 : 1;
        const bOwn = ownPrefix && (b.SnapshotName ?? "").startsWith(ownPrefix) ? 0 : 1;
        if (aOwn !== bOwn) return aOwn - bOwn;
        return snapshotTime(a) - snapshotTime(b);
      });
    for (const snapshot of ordered) {
      if (used <= target) return;
      const own = !!ownPrefix && (snapshot.SnapshotName ?? "").startsWith(ownPrefix);
      const ageMs = this.now() - snapshotTime(snapshot);
      // At the cap, a young snapshot is deleted too: leaving it would make the next create fail.
      if (!own && !options.force && ageMs >= 0 && ageMs < AGS_SNAPSHOT_FRESH_MS && used < AGS_SNAPSHOT_QUOTA) continue;
      if (await this.deleteSnapshot(snapshot.SnapshotId)) used -= 1;
    }
  }

  private async listSnapshots(): Promise<AgsSnapshot[]> {
    const out: AgsSnapshot[] = [];
    let offset = 0;
    for (;;) {
      const page = await this.api<{ SnapshotSet?: AgsSnapshot[]; TotalCount?: number }>(
        "DescribeSandboxSnapshotList",
        { Limit: 100, Offset: offset },
      );
      const batch = page.SnapshotSet ?? [];
      out.push(...batch);
      offset += batch.length;
      if (!batch.length || batch.length < 100 || offset > 500 || (page.TotalCount !== undefined && offset >= page.TotalCount)) break;
    }
    return out;
  }

  private async deleteSnapshot(snapshotId: string): Promise<boolean> {
    try {
      await this.api("DeleteSandboxSnapshot", { SnapshotId: snapshotId });
      return true;
    } catch (error) {
      if (error instanceof TencentApiError && /NotFound|NotExist/i.test(error.code)) return true;
      console.warn("[sandbox-broker] could not delete an AGS snapshot", {
        snapshotId,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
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
    const toolId = await this.resolveToolId();
    let nextToken: string | undefined;
    do {
      const page = await this.api<{ InstanceSet?: AgsInstance[]; NextToken?: string }>("DescribeSandboxInstanceList", {
        MaxResults: 100,
        // Without ToolId the list is account-wide, so a control plane sees the
        // other environments' instances and reconcile() destroys them as orphans.
        ...(toolId ? { ToolId: toolId } : {}),
        ...(nextToken ? { NextToken: nextToken } : {}),
      });
      for (const instance of page.InstanceSet ?? []) {
        if (instance.Status === "STOPPED") continue;
        // Belt and braces: keep only this environment's own tool, whichever side filtered.
        if (toolId) {
          if (instance.ToolId && instance.ToolId !== toolId) continue;
        } else if (instance.ToolName && instance.ToolName !== this.config.toolName) {
          continue;
        }
        const tag = (key: string) => instance.Metadata?.find((m) => m.Name === key)?.Value;
        const id = tag(SANDBOX_ID_KEY);
        const perPlaneId = tag(this.perPlaneIdKey);
        const sandboxId = id || perPlaneId || tag(LEGACY_ID_KEY);
        // Instances without any of our keys belong to another control plane or
        // another user of the account; never touch them.
        if (!sandboxId) continue;
        const live: LiveProviderInstance = {
          providerRef: instance.InstanceId, sandboxId, running: instance.Status === "RUNNING",
        };
        // Legacy hosts remain visible for liveness, but never prove ownership for cleanup.
        if (id) {
          const plane = tag(PLANE_KEY);
          if (plane !== this.controlPlane) continue;
          live.controlPlane = plane;
          const ms = tag(CREATED_KEY);
          if (ms && /^\d{13}$/.test(ms)) live.createdAt = new Date(Number(ms)).toISOString();
        } else if (perPlaneId) {
          // The key name itself carries this plane, so the instance is ours by
          // construction: no PLANE_KEY to compare, and ownership is not in doubt.
          live.controlPlane = this.controlPlane;
        }
        out.push(live);
      }
      nextToken = page.NextToken || undefined;
    } while (nextToken);
    return out;
  }

  async isAlive(providerRef: string, endpoint: string | null): Promise<boolean> {
    let status: string | null;
    try {
      status = await this.status(providerRef);
    } catch (error) {
      if (error instanceof TencentApiError && /NotFound|NotExist/i.test(error.code)) return false;
      await new Promise((r) => setTimeout(r, Math.min(this.healthIntervalMs, 250)));
      try {
        status = await this.status(providerRef);
      } catch (retryError) {
        if (retryError instanceof TencentApiError && /NotFound|NotExist/i.test(retryError.code)) return false;
        // Transient DescribeSandboxInstanceList errors (network glitch, API throttling)
        // are not proof the sandbox died; preserve the live instance.
        return true;
      }
    }
    if (status !== "RUNNING") return false;
    if (!endpoint) return true;
    if (await this.probe(endpoint, await this.accessHeaders(providerRef))) return true;
    // Cached AGS tokens can become stale/invalidated before expiresAt; clear cache
    // and retry once with a fresh token before treating the sandbox as unreachable.
    this.tokens.delete(providerRef);
    await new Promise((r) => setTimeout(r, Math.min(this.healthIntervalMs, 250)));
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
  async accessHeaders(providerRef: string, options: { forceRefresh?: boolean } = {}): Promise<Record<string, string>> {
    if (options.forceRefresh) this.tokens.delete(providerRef);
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

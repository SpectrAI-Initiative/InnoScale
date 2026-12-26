/**
 * Sandbox Broker contract (InnoScale-OpenCode-Runtime改造需求 §4.5 / §6.4,
 * InnoScale-Sandbox弹性扩容需求 §3 / §8).
 *
 * The control plane calls the broker in-process after the Billing gate. The
 * broker owns instance lifecycle and quota; it never proxies OpenCode traffic,
 * writes L1 transcripts, or injects L3 memory.
 */

export type SandboxTierId = "general";

export interface SandboxTier {
  id: SandboxTierId;
  cpu: number;
  memoryMiB: number;
  diskGiB: number;
}

export type ProviderName = "docker" | "ags" | "cvm";

/**
 * creating: slot reserved, provider call in flight
 * bound:    ready, idle between turns
 * busy:     a turn is running (the Gateway marks this)
 * paused:   stopped but resumable; does not count against the user quota
 * terminated / failed: final
 */
export type SandboxStatus =
  | "creating"
  | "bound"
  | "busy"
  | "pausing"
  | "releasing"
  | "paused"
  | "terminated"
  | "failed";

export const ACTIVE_STATUSES: readonly SandboxStatus[] = ["creating", "bound", "busy"];
export const LIVE_STATUSES: readonly SandboxStatus[] = [...ACTIVE_STATUSES, "paused", "pausing", "releasing"];

export type ReleaseReason =
  | "user"
  | "idle_ttl"
  /**
   * A paused sandbox nobody came back for. `idle_ttl` only pauses; without a
   * second, longer TTL on `paused` the instance and its AGS snapshot sit in the
   * account's quota forever. This reason is terminal: the checkpoint is freed.
   */
  | "paused_ttl"
  | "admin_reclaim"
  | "session_closed"
  | "orphan"
  | "crash"
  /** The sandbox's relay token expired or the platform keys were rotated. */
  | "credentials_expired"
  /** An administrator suspended the user's billing account. */
  | "billing_suspended"
  /**
   * Another session of the same user needed a quota slot. Only idle (`bound`)
   * sandboxes are yielded; busy / creating ones are never preempted.
   */
  | "quota_yield";

export interface SandboxRecord {
  id: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  /** Control plane that owns this row (`CONTROL_PLANE_ENV`); isolates pre vs prod. */
  controlPlane: string;
  provider: ProviderName;
  providerRef: string | null;
  tier: SandboxTierId;
  cpu: number;
  memoryMiB: number;
  diskGiB: number;
  runtimePin: string | null;
  endpoint: string | null;
  status: SandboxStatus;
  statusDetail: string | null;
  lastCheckpointId: string | null;
  lastCheckpointAt: string | null;
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
  readyAt: string | null;
  releasedAt: string | null;
  releaseReason: ReleaseReason | null;
  /**
   * Generation of the platform keys this sandbox's credentials were derived
   * from (see broker/credentials.ts). null: created before per-sandbox
   * credentials, or without any.
   */
  credentialKeyId?: string | null;
}

export type SandboxEventType =
  | "ensure_reused"
  | "create_requested"
  | "created"
  | "create_failed"
  | "resumed"
  | "quota_rejected"
  | "capacity_rejected"
  | "circuit_open"
  | "busy"
  | "idle"
  | "paused"
  | "checkpoint_ok"
  | "checkpoint_failed"
  | "checkpoint_skipped"
  | "released"
  | "release_failed"
  | "orphan_destroyed"
  | "marked_failed"
  | "maintenance";

export interface SandboxEvent {
  id: string;
  instanceId: string | null;
  userId: string | null;
  sessionId: string | null;
  type: SandboxEventType;
  /** cpu × seconds the instance was alive; set on final events for metering */
  coreSeconds: number | null;
  detail: Record<string, unknown> | null;
  createdAt: string;
}

export interface EnsureInput {
  userId: string;
  workspaceId: string;
  /** Product session id (control-plane mapping key). One active sandbox per session per control plane. */
  sessionId: string;
  /**
   * Workspace folder as stored on the workspace row (e.g. /research/u1/proj).
   * Providers map it to their own mount source (L0).
   */
  workspacePath: string;
  tier?: SandboxTierId;
  /**
   * Short-lived env for the runtime (e.g. relay credentials). Long-lived
   * platform secrets are refused — see assertRuntimeEnvAllowed.
   */
  runtimeEnv?: Record<string, string>;
  /**
   * Set by SandboxQueueDispatcher when promoting a queued conversation so the
   * anti-line-jumping guard allows this call to claim the slot.
   */
  fromQueue?: boolean;
}

export interface EnsureResult {
  sandboxId: string;
  status: SandboxStatus;
  endpoint: string;
  runtimePin: string | null;
  /** true when an existing sandbox for this session was returned */
  reused: boolean;
  /** "restored" when a checkpoint was applied, "degraded" when restore failed */
  runtimeStatus: "fresh" | "resumed" | "restored" | "degraded";
  checkpointId: string | null;
  /** Why the runtime is degraded, or what was not restored. Empty otherwise. */
  restoreNotes: string[];
  /**
   * Headers the Gateway must add to every request to `endpoint` (AGS access
   * token). Empty for the docker provider. They expire: on 401/403 call
   * broker.endpointHeaders(sessionId) for fresh ones.
   */
  endpointHeaders: Record<string, string>;
}

export interface ReleaseInput {
  sessionId?: string;
  sandboxId?: string;
  reason: ReleaseReason;
  /** Skip the checkpoint gate (admin escape hatch when the runtime is wedged). */
  force?: boolean;
  /** When set, only release if the sandbox belongs to this user. */
  userId?: string;
}

export interface ReleaseResult {
  sandboxId: string;
  status: "terminated" | "paused";
  checkpointId: string | null;
}

/* ---------- provider ---------- */

export interface RuntimeImage {
  pinId: string | null;
  image: string;
  port: number;
  command?: string[];
  healthPath: string;
}

export interface ProviderCreateInput {
  sandboxId: string;
  userId: string;
  sessionId: string;
  workspaceId: string;
  workspacePath: string;
  tier: SandboxTier;
  runtime: RuntimeImage;
  env: Record<string, string>;
  /** Uncompressed tar of runtime state (paths relative to /) to place before the runtime starts. */
  initialState?: Buffer;
  /** Provider-specific restore handle (e.g. an AGS snapshot id). */
  restoreState?: unknown;
}

export interface ProviderInstance {
  providerRef: string;
  endpoint: string;
}

export interface LiveProviderInstance {
  /** Explicit ownership, absent on legacy AGS instances and local providers. */
  controlPlane?: string;
  providerRef: string;
  sandboxId: string | null;
  running: boolean;
  /** Optional ISO creation timestamp used by reconcile to guard freshly spawning containers. */
  createdAt?: string;
}

export interface SandboxProvider {
  readonly name: ProviderName;
  /** Create the instance and wait until the runtime answers its health check. */
  create(input: ProviderCreateInput, signal?: AbortSignal): Promise<ProviderInstance>;
  /** Idempotent: destroying a missing instance resolves. */
  destroy(providerRef: string): Promise<void>;
  /** Instances this provider created, for orphan reconciliation. */
  list(): Promise<LiveProviderInstance[]>;
  /** Cheap liveness probe; false means the instance is gone or not answering. */
  isAlive(providerRef: string, endpoint: string | null): Promise<boolean>;
  pause?(providerRef: string): Promise<void>;
  resume?(providerRef: string, runtime: RuntimeImage): Promise<ProviderInstance>;
  /** Auth headers for the runtime endpoint (AGS tokens); absent means none needed. */
  accessHeaders?(providerRef: string, options?: { forceRefresh?: boolean }): Promise<Record<string, string>>;
  /**
   * Basic-auth password this instance was started with. The process password
   * can change later; the instance keeps the one it was given. Absent when
   * the provider cannot read it back.
   */
  runtimePassword?(providerRef: string): Promise<string | null>;
  /**
   * One env value baked into the instance at create time. Used to notice a
   * relay key that no longer matches the control plane. Absent when the
   * provider cannot read env back.
   */
  bakedEnv?(providerRef: string, key: string): Promise<string | null>;
  /** Run a command inside the sandbox (checkpoint export / restore checks). */
  exec?(
    providerRef: string,
    command: string[],
    options?: { input?: Buffer; timeoutMs?: number },
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }>;
  /**
   * Whether `create({ initialState })` can put state back before the runtime starts.
   * A provider may support exec (so checkpoints can be exported) but not restore yet;
   * the broker keeps checkpoints off until this is not false.
   */
  supportsRestore?: boolean;
  /**
   * Snapshot the provider state for restore (AGS). Absent means no provider-native
   * state. Resolves null when a snapshot cannot be taken without exceeding the
   * account quota — the caller keeps the previous handle and still reclaims.
   */
  snapshotState?(providerRef: string): Promise<unknown>;
  /**
   * Free a provider state that a newer checkpoint replaced. AGS snapshots
   * count against a small per-account quota (10), so a superseded one must go.
   */
  dropState?(state: unknown): Promise<void>;
  /**
   * Whether a restore handle that an older checkpoint stored can still be
   * started from. Absent means the provider cannot tell. A handle is not
   * usable after `create({ restoreState })` returned from it (AGS turns the
   * snapshot into the instance), or after quota reclaim deleted it.
   */
  stateAvailable?(state: unknown): Promise<boolean>;
  /**
   * Delete oldest provider snapshots until the account is below its cap.
   * AGS allows 10; a create that lands on the cap fails with
   * LimitExceeded.SandboxSnapshot and then blocks reclaim.
   */
  reclaimSnapshots?(): Promise<void>;
}

/* ---------- checkpoint (L2) ---------- */

export interface CheckpointContext {
  record: SandboxRecord;
  reason: "pre_reclaim" | "user" | "periodic" | "crash_best_effort";
  /**
   * false: write the COS checkpoint but do not take a provider snapshot.
   * Pause keeps the instance disk, so an AGS snapshot would only spend the
   * account quota. Default true.
   */
  providerSnapshot?: boolean;
}

export interface CheckpointTarget {
  userId: string;
  workspaceId: string;
  sessionId: string;
}

export interface LoadedCheckpoint {
  checkpointId: string;
  /** Uncompressed tar of runtime state, placed into the new sandbox before start. */
  state: Buffer | null;
  manifest: unknown;
  /** Provider-specific restore handle stored in the manifest. */
  providerState?: unknown;
}

export interface RestoreCheck {
  ok: boolean;
  /** Human-readable reasons when not ok (e.g. "3 workspace files from the checkpoint are missing"). */
  notes: string[];
}

/**
 * L2 checkpoint hooks. The broker decides *when* (before reclaim, periodic,
 * on demand) and wires restore into ensure; the implementation decides
 * *what* (see checkpoint/runtime-checkpoints.ts).
 */
export interface CheckpointHooks {
  checkpoint(ctx: CheckpointContext): Promise<{ checkpointId: string }>;
  /** Latest checkpoint of a session, or null when there is none. */
  load?(target: CheckpointTarget): Promise<LoadedCheckpoint | null>;
  /** After the new sandbox is ready: is the restored working state usable? */
  verify?(ctx: { record: SandboxRecord; checkpoint: LoadedCheckpoint }): Promise<RestoreCheck>;
  /**
   * The session is gone for good: free whatever its newest checkpoint still
   * holds. `dropState` only runs when a *newer* checkpoint supersedes an older
   * one, so the checkpoint taken by the final release would otherwise keep its
   * AGS snapshot forever — and those count against a per-account quota of 10.
   * Best effort: the release already succeeded by the time this runs.
   */
  forget?(target: CheckpointTarget): Promise<void>;
  /**
   * The running sandbox was started from `checkpoint`'s provider state, which
   * the provider consumed. The checkpoint's stored copy must not be handed out
   * again: a later checkpoint that takes no new snapshot keeps the previous
   * handle, and would otherwise store one that no longer exists.
   */
  consume?(checkpoint: LoadedCheckpoint): Promise<void>;
}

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
  | "paused"
  | "terminated"
  | "failed";

export const ACTIVE_STATUSES: readonly SandboxStatus[] = ["creating", "bound", "busy"];
export const LIVE_STATUSES: readonly SandboxStatus[] = [...ACTIVE_STATUSES, "paused"];

export type ReleaseReason =
  | "user"
  | "idle_ttl"
  | "admin_reclaim"
  | "session_closed"
  | "orphan"
  | "crash";

export interface SandboxRecord {
  id: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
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
  /** Product session id (control-plane mapping key). One active sandbox per session. */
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
}

export interface ProviderInstance {
  providerRef: string;
  endpoint: string;
}

export interface LiveProviderInstance {
  providerRef: string;
  sandboxId: string | null;
  running: boolean;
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
}

/* ---------- checkpoint (L2) ---------- */

export interface CheckpointContext {
  record: SandboxRecord;
  reason: "pre_reclaim" | "user" | "periodic" | "crash_best_effort";
}

export interface RestoreContext {
  record: SandboxRecord;
  checkpointId: string;
}

/**
 * L2 checkpoint hooks. The broker decides *when* (before reclaim, on demand);
 * the implementation decides *what* (OpenCode SQLite export + manifest → COS).
 * Wired in a later wave; until then release records `checkpoint_skipped`.
 */
export interface CheckpointHooks {
  checkpoint(ctx: CheckpointContext): Promise<{ checkpointId: string }>;
  restore?(ctx: RestoreContext): Promise<void>;
  /** Latest checkpoint for a session, if any. */
  latest?(sessionId: string): Promise<string | null>;
}

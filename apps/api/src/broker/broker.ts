import crypto from "crypto";
import { CircuitBreaker } from "./circuit-breaker";
import { assertRuntimeEnvAllowed, type BrokerConfig } from "./config";
import { credentialsExpireAt, type SandboxCredentials } from "./credentials";
import {
  SandboxCapacityError,
  SandboxCheckpointError,
  SandboxCircuitOpenError,
  SandboxDisabledError,
  SandboxError,
  SandboxNotFoundError,
  SandboxOwnershipError,
  SandboxProviderError,
  SandboxQuotaExceededError,
} from "./errors";
import type { SandboxStore } from "./store";
import { resolveTier } from "./tiers";
import {
  ACTIVE_STATUSES,
  LIVE_STATUSES,
  type CheckpointHooks,
  type CheckpointTarget,
  type EnsureInput,
  type EnsureResult,
  type LoadedCheckpoint,
  type ProviderInstance,
  type ReleaseInput,
  type ReleaseReason,
  type ReleaseResult,
  type SandboxEvent,
  type SandboxEventType,
  type SandboxProvider,
  type SandboxRecord,
  type SandboxStatus,
} from "./types";

export interface BrokerLogger {
  info(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
  error(message: string, detail?: Record<string, unknown>): void;
}

const consoleLogger: BrokerLogger = {
  info: (m, d) => console.info(`[sandbox-broker] ${m}`, d ?? ""),
  warn: (m, d) => console.warn(`[sandbox-broker] ${m}`, d ?? ""),
  error: (m, d) => console.error(`[sandbox-broker] ${m}`, d ?? ""),
};

export interface QueueAheadContext {
  userId: string;
  sessionId: string;
  userActiveCount: number;
  userCanSelfYield: boolean;
  platformActiveCount: number;
  platformIdleCount: number;
  maxPerUser: number;
  maxInstances: number;
}

export interface BrokerDeps {
  config: BrokerConfig;
  store: SandboxStore;
  provider: SandboxProvider;
  /** L2 checkpoint/restore. Optional until the checkpoint wave lands. */
  checkpoints?: CheckpointHooks;
  /**
   * Runs after a successful checkpoint and before the instance goes away
   * (release or pause). The control plane copies the OpenCode transcript into
   * COS here. Failures are logged and never block reclaim.
   */
  onBeforeRelease?: (
    record: SandboxRecord,
    reason: ReleaseReason,
    /** Present when the instance is destroyed; absent when it is only paused. */
    options?: { terminal: true },
  ) => Promise<void>;
  /**
   * Runs when a turn goes idle (`markIdle`) while the sandbox is still up.
   * Same best-effort rule as `onBeforeRelease`.
   */
  onIdle?: (record: SandboxRecord) => Promise<void>;
  /**
   * Whether the sandbox's runtime is still running a turn of its session.
   * False only when the runtime answered and no turn is running; null when it
   * cannot be asked. Without it the Gateway's word about a turn is all the
   * broker has.
   */
  isTurnRunning?: (record: SandboxRecord) => Promise<boolean | null>;
  /**
   * Per-sandbox relay token and OpenCode password, put into each sandbox at
   * create. A sandbox whose credentials expired or were derived from rotated
   * keys is replaced from its checkpoint on the next continue.
   */
  credentials?: SandboxCredentials;
  /** Called asynchronously whenever a slot transitions out of active (`idle`, `paused`, `terminated`, `failed`). */
  onSlotAvailable?: () => void;
  /** Called asynchronously on every host state transition so SSE listeners update immediately. */
  onStateChange?: (userId: string | null, reason: string) => void;
  /** Anti-line-jumping check for direct non-queued `ensure` / `wake` calls. */
  checkQueueAhead?: (ctx: QueueAheadContext) => Promise<"user_quota" | "platform_capacity" | null>;
  now?: () => Date;
  newId?: (kind: "sandbox" | "event") => string;
  logger?: BrokerLogger;
}

export interface ReapSummary {
  released: string[];
  failed: Array<{ sandboxId: string; error: string }>;
  staleCreatesFailed: string[];
  /** Paused sandboxes released for good because nobody resumed them in time. */
  pausedReleased: string[];
}

export interface ReconcileSummary {
  orphansDestroyed: string[];
  markedFailed: string[];
}

export interface Watermark {
  byStatus: Record<string, number>;
  active: number;
  maxInstances: number;
  maxPerUser: number;
  breakerOpen: boolean;
  breakerRetryAfterSec: number;
}

const POLL_INTERVAL_MS = 500;
/** Start of `statusDetail` on a sandbox that runs without its last checkpoint. */
const RESTORE_DEGRADED_PREFIX = "restore_degraded: ";
/** A turn younger than this is left to the Gateway that started it; only older busy sandboxes are checked by maintenance. */
const BUSY_SETTLE_GRACE_MS = 30_000;

/**
 * envd has no stdin, so writeFile hands the payload to `execve` as one argv
 * entry and Linux caps a single entry at MAX_ARG_STRLEN (128 KiB) — a bigger
 * one fails with "argument list too long". 65535 is the largest multiple of 3
 * under that ceiling once base64 inflates it by 4/3, and a multiple of 3
 * encodes without padding, so the pieces decode back into one contiguous file.
 */
const WRITE_CHUNK_BYTES = 65_535;
/** Each chunk costs an exec round trip, so cap a single file at 128 of them. */
const WRITE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_QUOTA_YIELD_RETRIES = 4;
const ORPHAN_GRACE_MS = 15_000;

class QuotaYieldAbortedError extends Error {
  constructor() {
    super("Quota yield aborted because the target sandbox became active");
  }
}

function defaultId(kind: "sandbox" | "event"): string {
  const raw = crypto.randomUUID().replace(/-/g, "");
  return kind === "sandbox" ? `sbx_${raw}` : `sbe_${raw}`;
}

/**
 * Sandbox Broker: one sandbox per active agent session, at most
 * `maxPerUser` active sandboxes per user, a platform-wide cap, and a
 * checkpoint gate before anything is reclaimed.
 */
export class SandboxBroker {
  private readonly config: BrokerConfig;
  private readonly store: SandboxStore;
  private readonly provider: SandboxProvider;
  private readonly checkpoints?: CheckpointHooks;
  private readonly onBeforeRelease?: BrokerDeps["onBeforeRelease"];
  private readonly onIdle?: BrokerDeps["onIdle"];
  private readonly isTurnRunning?: BrokerDeps["isTurnRunning"];
  private readonly credentials?: SandboxCredentials;
  private readonly now: () => Date;
  private readonly newId: (kind: "sandbox" | "event") => string;
  private readonly log: BrokerLogger;
  private readonly breaker: CircuitBreaker;
  private onSlotAvailable?: () => void;
  private onStateChange?: (userId: string | null, reason: string) => void;
  private checkQueueAhead?: BrokerDeps["checkQueueAhead"];
  /** In-process de-duplication of concurrent ensures for one session. */
  private readonly inflight = new Map<string, { userId: string; promise: Promise<EnsureResult> }>();
  /** In-process de-duplication of concurrent system reclaims (`quota_yield` / `idle_ttl`). */
  private readonly reclaiming = new Map<string, Promise<void>>();
  /** In-flight intentional stop/destroy operations so Gateway returns 409/410 instead of 502. */
  private readonly stopping = new Map<string, "paused" | "terminated">();
  /** Only the latest idle export may free a busy slot. A new turn invalidates it. */
  private readonly idleExports = new Map<string, symbol>();
  /** AbortControllers for in-flight creates so session_closed cancels container creation immediately. */
  private readonly creatingControllers = new Map<string, AbortController>();

  constructor(deps: BrokerDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.provider = deps.provider;
    this.checkpoints = deps.checkpoints;
    this.onBeforeRelease = deps.onBeforeRelease;
    this.onIdle = deps.onIdle;
    this.isTurnRunning = deps.isTurnRunning;
    this.credentials = deps.credentials;
    this.onSlotAvailable = deps.onSlotAvailable;
    this.onStateChange = deps.onStateChange;
    this.checkQueueAhead = deps.checkQueueAhead;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? defaultId;
    this.log = deps.logger ?? consoleLogger;
    this.breaker = new CircuitBreaker(deps.config.breaker, () => this.now().getTime());
  }

  /** Attach or replace queue coordination callbacks after construction. */
  setQueueHooks(hooks: {
    onSlotAvailable?: () => void;
    checkQueueAhead?: BrokerDeps["checkQueueAhead"];
  }): void {
    this.onSlotAvailable = hooks.onSlotAvailable;
    this.checkQueueAhead = hooks.checkQueueAhead;
  }

  /** Attach or replace state-change notification callback for live SSE pushes. */
  setStateChangeHook(hook?: (userId: string | null, reason: string) => void): void {
    this.onStateChange = hook;
  }

  private notifySlotAvailable(): void {
    const hook = this.onSlotAvailable;
    if (hook) queueMicrotask(hook);
  }

  private notifyStateChange(userId: string | null, reason: string): void {
    const hook = this.onStateChange;
    if (hook) {
      queueMicrotask(() => {
        try {
          hook(userId, reason);
        } catch {
          // Notification observers must never interfere with broker mutations.
        }
      });
    }
  }

  /** Whether a sandbox is currently mid-pause or mid-destroy. */
  stoppingState(sandboxId: string): "paused" | "terminated" | null {
    return this.stopping.get(sandboxId) ?? null;
  }

  /* ------------------------------------------------------------ ensure */

  /**
   * Return a ready sandbox for the session, creating or resuming one when
   * needed. Idle (`bound`) sandboxes of other sessions are paused/released to
   * free a slot when the user is at `maxPerUser`. Throws
   * SandboxQuotaExceededError (429) only when every other active sandbox is
   * busy or still creating.
   */
  async ensure(input: EnsureInput): Promise<EnsureResult> {
    if (this.config.mode === "off") throw new SandboxDisabledError();
    for (const key of ["userId", "workspaceId", "sessionId", "workspacePath"] as const) {
      if (!input[key]?.trim()) throw new SandboxError(`${key} is required`, "sandbox_bad_request", 400);
    }

    const existing = this.inflight.get(input.sessionId);
    if (existing) {
      if (existing.userId !== input.userId) throw new SandboxOwnershipError();
      const result = await existing.promise;
      return { ...result, reused: true };
    }

    const promise = this.ensureOnce(input, true);
    this.inflight.set(input.sessionId, { userId: input.userId, promise });
    try {
      return await promise;
    } finally {
      this.inflight.delete(input.sessionId);
    }
  }

  /**
   * Make a session's existing sandbox reachable again. A paused sandbox is
   * resumed; one that is already running is reused. This never creates a
   * sandbox, so opening a conversation cannot skip `continue` and its billing
   * check. The Gateway calls it when the stored endpoint is gone.
   */
  async wake(sessionId: string): Promise<EnsureResult> {
    if (this.config.mode === "off") throw new SandboxDisabledError();
    const existing = this.inflight.get(sessionId);
    if (existing) {
      const result = await existing.promise;
      return { ...result, reused: true };
    }

    const live = await this.store.findLiveBySession(sessionId);
    if (!live) throw new SandboxNotFoundError();

    const raced = this.inflight.get(sessionId);
    if (raced) {
      if (raced.userId !== live.userId) throw new SandboxOwnershipError();
      const result = await raced.promise;
      return { ...result, reused: true };
    }

    const promise = this.wakeOnce(live);
    this.inflight.set(sessionId, { userId: live.userId, promise });
    try {
      return await promise;
    } finally {
      this.inflight.delete(sessionId);
    }
  }

  private async wakeOnce(live: SandboxRecord, yieldAttempts = 0): Promise<EnsureResult> {
    const input: EnsureInput = {
      userId: live.userId,
      workspaceId: live.workspaceId,
      sessionId: live.sessionId,
      workspacePath: "/",
    };
    if (live.status === "bound" || live.status === "busy") return this.reuse(live, input, false);
    if (live.status === "creating") return this.waitForCreate(live, input, false);
    if (live.status !== "paused") throw new SandboxNotFoundError();
    const stale = this.credentialsStale(live);
    if (stale) {
      // wake never creates; the next continue starts one from the checkpoint.
      await this.retire(live, stale);
      throw new SandboxNotFoundError();
    }

    const decision = await this.store.withGlobalLock("slot_alloc", async () => {
      const current = await this.store.get(live.id);
      if (!current || current.status !== "paused") return { kind: "stale" as const };
      const active = await this.store.listByUser(live.userId, ACTIVE_STATUSES, "account");
      const localSessionIds = active.filter((r) => r.controlPlane === this.store.controlPlane).map((r) => r.sessionId);
      const selfVictims =
        active.length >= this.config.maxPerUser
          ? this.pickQuotaYieldVictims(active, live.sessionId, active.length - this.config.maxPerUser + 1)
          : null;
      const platformActive = await this.store.countByStatus(ACTIVE_STATUSES);
      if (this.checkQueueAhead) {
        const platformIdle = await this.store.countByStatus(["bound"]);
        const ahead = await this.checkQueueAhead({
          userId: live.userId,
          sessionId: live.sessionId,
          userActiveCount: active.length,
          userCanSelfYield: Boolean(selfVictims && selfVictims.length > 0),
          platformActiveCount: platformActive,
          platformIdleCount: platformIdle,
          maxPerUser: this.config.maxPerUser,
          maxInstances: this.config.maxInstances,
        });
        if (ahead === "user_quota") {
          await this.event("quota_rejected", null, live.userId, live.sessionId, {
            limit: this.config.maxPerUser,
            activeSessionIds: localSessionIds,
            queuedAhead: true,
          });
          throw new SandboxQuotaExceededError(
            this.config.maxPerUser,
            localSessionIds,
          );
        }
        if (ahead === "platform_capacity") {
          await this.event("capacity_rejected", null, live.userId, live.sessionId, {
            active: platformActive,
            maxInstances: this.config.maxInstances,
            queuedAhead: true,
          });
          throw new SandboxCapacityError(undefined, this.config.maxInstances, platformActive);
        }
      }
      if (active.length >= this.config.maxPerUser) {
        if (selfVictims && yieldAttempts < MAX_QUOTA_YIELD_RETRIES) {
          return { kind: "yield" as const, victims: selfVictims };
        }
        await this.event("quota_rejected", null, live.userId, live.sessionId, {
          limit: this.config.maxPerUser,
          activeSessionIds: localSessionIds,
        });
        throw new SandboxQuotaExceededError(
          this.config.maxPerUser,
          localSessionIds,
        );
      }
      if (platformActive >= this.config.maxInstances) {
        const needed = platformActive - this.config.maxInstances + 1;
        const platformVictims =
          yieldAttempts < MAX_QUOTA_YIELD_RETRIES
            ? await this.pickPlatformYieldVictims(live.sessionId, needed)
            : null;
        if (platformVictims) {
          return { kind: "yield" as const, victims: platformVictims };
        }
        await this.event("capacity_rejected", null, live.userId, live.sessionId, {
          active: platformActive,
          maxInstances: this.config.maxInstances,
        });
        throw new SandboxCapacityError(undefined, this.config.maxInstances, platformActive);
      }
      if (this.breaker.isOpen()) {
        const retryAfterSec = this.breaker.retryAfterSec();
        await this.event("circuit_open", null, live.userId, live.sessionId, { retryAfterSec });
        throw new SandboxCircuitOpenError(retryAfterSec);
      }
      const nowIso = this.now().toISOString();
      const reserved = await this.store.updateIfStatus(current.id, ["paused"], {
        status: "creating",
        statusDetail: "resuming",
        updatedAt: nowIso,
      });
      if (!reserved) return { kind: "stale" as const };
      return { kind: "resume" as const, record: reserved };
    });

    if (decision.kind === "stale") {
      const current = await this.store.findLiveBySession(live.sessionId);
      if (!current) throw new SandboxNotFoundError();
      return this.wakeOnce(current, yieldAttempts);
    }
    if (decision.kind === "yield") {
      try {
        await this.yieldQuotaSlots(decision.victims, live.sessionId);
      } catch (error) {
        if (!(error instanceof QuotaYieldAbortedError)) throw error;
      }
      return this.wakeOnce(live, yieldAttempts + 1);
    }
    this.notifyStateChange(decision.record.userId, "resuming");
    return this.resume(decision.record);
  }

  private assertStable(record: SandboxRecord) {
    if (record.status === "pausing" || record.status === "releasing" ||
        record.statusDetail === "pausing" || record.statusDetail === "releasing") {
      throw new SandboxError("Sandbox shutdown is in progress", "sandbox_busy", 409);
    }
  }

  private async ensureOnce(input: EnsureInput, allowRetry: boolean, yieldAttempts = 0): Promise<EnsureResult> {
    const tier = resolveTier(input.tier ?? this.config.defaultTier);
    const env = assertRuntimeEnvAllowed(input.runtimeEnv);

    const decision = await this.store.withGlobalLock("slot_alloc", async () => {
      const live = await this.store.findLiveBySession(input.sessionId);
      if (live && live.userId !== input.userId) throw new SandboxOwnershipError();

      if (live) this.assertStable(live);
      if (live && (live.status === "bound" || live.status === "busy")) {
        return { kind: "reuse" as const, record: live };
      }
      if (live && live.status === "creating") {
        return { kind: "wait" as const, record: live };
      }
      if (live && live.status === "paused" && this.credentialsStale(live)) {
        return { kind: "retire" as const, record: live };
      }

      // A new slot is needed (fresh create, or resume of a paused sandbox).
      const active = await this.store.listByUser(input.userId, ACTIVE_STATUSES, "account");
      const localSessionIds = active.filter((r) => r.controlPlane === this.store.controlPlane).map((r) => r.sessionId);
      const selfVictims =
        active.length >= this.config.maxPerUser
          ? this.pickQuotaYieldVictims(active, input.sessionId, active.length - this.config.maxPerUser + 1)
          : null;
      const platformActive = await this.store.countByStatus(ACTIVE_STATUSES);
      if (!input.fromQueue && this.checkQueueAhead) {
        const platformIdle = await this.store.countByStatus(["bound"]);
        const ahead = await this.checkQueueAhead({
          userId: input.userId,
          sessionId: input.sessionId,
          userActiveCount: active.length,
          userCanSelfYield: Boolean(selfVictims && selfVictims.length > 0),
          platformActiveCount: platformActive,
          platformIdleCount: platformIdle,
          maxPerUser: this.config.maxPerUser,
          maxInstances: this.config.maxInstances,
        });
        if (ahead === "user_quota") {
          await this.event("quota_rejected", null, input.userId, input.sessionId, {
            limit: this.config.maxPerUser,
            activeSessionIds: localSessionIds,
            queuedAhead: true,
          });
          throw new SandboxQuotaExceededError(
            this.config.maxPerUser,
            localSessionIds,
          );
        }
        if (ahead === "platform_capacity") {
          await this.event("capacity_rejected", null, input.userId, input.sessionId, {
            active: platformActive,
            maxInstances: this.config.maxInstances,
            queuedAhead: true,
          });
          throw new SandboxCapacityError(undefined, this.config.maxInstances, platformActive);
        }
      }
      if (active.length >= this.config.maxPerUser) {
        if (selfVictims && yieldAttempts < MAX_QUOTA_YIELD_RETRIES) {
          return { kind: "yield" as const, victims: selfVictims };
        }
        await this.event("quota_rejected", null, input.userId, input.sessionId, {
          limit: this.config.maxPerUser,
          activeSessionIds: localSessionIds,
        });
        throw new SandboxQuotaExceededError(
          this.config.maxPerUser,
          localSessionIds,
        );
      }
      if (platformActive >= this.config.maxInstances) {
        const needed = platformActive - this.config.maxInstances + 1;
        const platformVictims =
          yieldAttempts < MAX_QUOTA_YIELD_RETRIES
            ? await this.pickPlatformYieldVictims(input.sessionId, needed)
            : null;
        if (platformVictims) {
          return { kind: "yield" as const, victims: platformVictims };
        }
        await this.event("capacity_rejected", null, input.userId, input.sessionId, {
          active: platformActive,
          maxInstances: this.config.maxInstances,
        });
        this.log.warn("platform sandbox cap reached", { active: platformActive });
        throw new SandboxCapacityError(undefined, this.config.maxInstances, platformActive);
      }
      if (this.breaker.isOpen()) {
        const retryAfterSec = this.breaker.retryAfterSec();
        await this.event("circuit_open", null, input.userId, input.sessionId, { retryAfterSec });
        throw new SandboxCircuitOpenError(retryAfterSec);
      }

      const nowIso = this.now().toISOString();
      if (live && live.status === "paused") {
        const reserved = await this.store.updateIfStatus(live.id, ["paused"], {
          status: "creating",
          statusDetail: "resuming",
          updatedAt: nowIso,
        });
        if (!reserved) {
          return { kind: "retry" as const };
        }
        return { kind: "resume" as const, record: reserved };
      }

      const record: SandboxRecord = {
        id: this.newId("sandbox"),
        userId: input.userId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        controlPlane: this.store.controlPlane,
        provider: this.provider.name,
        providerRef: null,
        tier: tier.id,
        cpu: tier.cpu,
        memoryMiB: tier.memoryMiB,
        diskGiB: tier.diskGiB,
        runtimePin: this.config.runtime.pinId,
        endpoint: null,
        status: "creating",
        statusDetail: null,
        lastCheckpointId: null,
        lastCheckpointAt: null,
        lastActiveAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        readyAt: null,
        releasedAt: null,
        releaseReason: null,
        credentialKeyId: this.credentials?.keyId ?? null,
      };
      await this.store.insert(record);
      await this.event("create_requested", record.id, record.userId, record.sessionId, {
        provider: record.provider,
        tier: record.tier,
        runtimePin: record.runtimePin,
      });
      return { kind: "create" as const, record };
    });

    switch (decision.kind) {
      case "retry":
        return this.ensureOnce(input, allowRetry, yieldAttempts);
      case "reuse":
        return this.reuse(decision.record, input, allowRetry);
      case "wait":
        return this.waitForCreate(decision.record, input, allowRetry);
      case "resume":
        this.notifyStateChange(decision.record.userId, "resuming");
        return this.resume(decision.record, input, allowRetry);
      case "create":
        this.notifyStateChange(decision.record.userId, "creating");
        return this.create(decision.record, input, tier, env);
      case "retire":
        await this.retire(decision.record, this.credentialsStale(decision.record) ?? "credentials expired");
        return this.ensureOnce(input, allowRetry, yieldAttempts);
      case "yield":
        try {
          await this.yieldQuotaSlots(decision.victims, input.sessionId);
        } catch (error) {
          if (!(error instanceof QuotaYieldAbortedError)) throw error;
        }
        return this.ensureOnce(input, allowRetry, yieldAttempts + 1);
    }
  }

  /**
   * Idle (`bound`) sandboxes of other sessions can give up their quota slot
   * when the user opens a new conversation. Busy / creating ones never do —
   * those are the only cases that still surface as 429.
   */
  private pickQuotaYieldVictims(
    active: SandboxRecord[],
    sessionId: string,
    needed: number,
  ): SandboxRecord[] | null {
    if (needed <= 0) return [];
    const candidates = active
      .filter(
        (record) =>
          record.controlPlane === this.store.controlPlane &&
          record.status === "bound" &&
          record.statusDetail !== "pausing" &&
          record.statusDetail !== "releasing" &&
          record.sessionId !== sessionId &&
          !this.reclaiming.has(record.id),
      )
      .sort((a, b) => Date.parse(a.lastActiveAt) - Date.parse(b.lastActiveAt));
    if (candidates.length < needed) return null;
    return candidates.slice(0, needed);
  }

  /**
   * When the platform-wide cap is hit, reclaim the least-recently-active idle
   * (`bound`) sandboxes across all users so one user's parked sessions never
   * stall another user's active request with a 503.
   */
  private async pickPlatformYieldVictims(
    sessionId: string,
    needed: number,
  ): Promise<SandboxRecord[] | null> {
    if (needed <= 0) return [];
    const bound = await this.store.list(["bound"]);
    const candidates = bound
      .filter(
        (record) =>
          record.statusDetail !== "pausing" &&
          record.statusDetail !== "releasing" &&
          record.sessionId !== sessionId &&
          !this.reclaiming.has(record.id),
      )
      .sort((a, b) => Date.parse(a.lastActiveAt) - Date.parse(b.lastActiveAt));
    if (candidates.length < needed) return null;
    return candidates.slice(0, needed);
  }

  /**
   * Reclaim an idle/expired sandbox on the system's behalf (`quota_yield` or
   * `idle_ttl`). Prefer pausing so the container/disk survives, and never let
   * an L2 checkpoint failure (e.g. CAM permission denial or AGS's 10-snapshot
   * cap) wedge new conversations, queued resumes, or idle cleanup:
   *   1. Try `pause(..., force: true)` (runs checkpoint once, logs any
   *      `checkpoint_failed` event, still syncs L1 COS + preserves disk).
   *   2. If `pause` itself fails, fall back to `release(..., force: true)`
   *      skipping the duplicate checkpoint attempt.
   */
  private async reclaimForSystem(
    record: SandboxRecord,
    reason: "quota_yield" | "idle_ttl",
    context: Record<string, unknown> = {},
  ): Promise<void> {
    const existing = this.reclaiming.get(record.id);
    if (existing) {
      await existing;
      return;
    }
    const work = (async () => {
      const fresh = await this.store.get(record.id);
      if (!fresh) return;
      if (reason === "quota_yield" && fresh.status !== "bound") {
        if (fresh.status === "busy") throw new QuotaYieldAbortedError();
        return;
      }
      if (reason === "idle_ttl" && fresh.status !== "bound" && fresh.status !== "busy") return;
      if (this.provider.pause) {
        try {
          await this.pauseInternal({ sandboxId: fresh.id, reason, force: true }, false);
          return;
        } catch (error) {
          if (error instanceof QuotaYieldAbortedError) throw error;
          if (error instanceof SandboxNotFoundError) return;
          this.log.warn("automatic pause failed; falling back to forced release", {
            sandboxId: fresh.id,
            sessionId: fresh.sessionId,
            reason,
            ...context,
            message: error instanceof Error ? error.message : String(error),
          });
          try {
            await this.releaseInternal({ sandboxId: fresh.id, reason, force: true }, true);
          } catch (releaseError) {
            if (releaseError instanceof SandboxNotFoundError) return;
            throw releaseError;
          }
          return;
        }
      }
      try {
        await this.releaseInternal({ sandboxId: fresh.id, reason, force: true }, false);
      } catch (releaseError) {
        if (releaseError instanceof SandboxNotFoundError) return;
        throw releaseError;
      }
    })();
    this.reclaiming.set(record.id, work);
    try {
      await work;
    } finally {
      if (this.reclaiming.get(record.id) === work) this.reclaiming.delete(record.id);
    }
  }

  /** Pause (or release) idle victims so `ensure` / `wake` can take their slots. */
  private async yieldQuotaSlots(victims: SandboxRecord[], forSessionId: string): Promise<void> {
    for (const victim of victims) {
      this.log.info("yielding idle sandbox for quota", {
        sandboxId: victim.id,
        sessionId: victim.sessionId,
        forSessionId,
      });
      try {
        await this.reclaimForSystem(victim, "quota_yield", { forSessionId });
      } catch (error) {
        if (error instanceof QuotaYieldAbortedError) throw error;
        this.log.warn("quota yield failed", {
          sandboxId: victim.id,
          sessionId: victim.sessionId,
          forSessionId,
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
  }

  private async reuse(
    record: SandboxRecord,
    input: EnsureInput,
    allowRetry: boolean,
  ): Promise<EnsureResult> {
    if (record.providerRef && !(await this.provider.isAlive(record.providerRef, record.endpoint))) {
      // Never hand out a dead endpoint (OpenCode 需求 §7.2 释放路径).
      await this.markFailed(record, "runtime not answering on reuse");
      if (allowRetry) return this.ensureOnce(input, false);
      throw new SandboxProviderError("The sandbox stopped responding. Try again.");
    }
    const stale = this.credentialsStale(record);
    if (stale) {
      // The model calls the Relay with the token baked at create time. Once it
      // expired or the keys behind it were rotated, every reply would be 401.
      await this.retire(record, stale);
      if (allowRetry) return this.ensureOnce(input, false);
      throw new SandboxNotFoundError();
    }
    const updated = await this.store.update(record.id, {
      lastActiveAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
    });
    await this.event("ensure_reused", record.id, record.userId, record.sessionId, null);
    return this.result(updated ?? record, true, "resumed");
  }

  private async waitForCreate(
    record: SandboxRecord,
    input: EnsureInput,
    allowRetry: boolean,
  ): Promise<EnsureResult> {
    // Another app instance is creating this session's sandbox.
    const deadline = this.now().getTime() + this.config.createTimeoutSec * 1000;
    while (this.now().getTime() < deadline) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const current = await this.store.get(record.id);
      if (!current) break;
      if (current.status === "bound" || current.status === "busy") {
        return this.result(current, true, "fresh");
      }
      if (current.status !== "creating") {
        if (allowRetry) return this.ensureOnce(input, false);
        break;
      }
    }
    throw new SandboxProviderError("Timed out waiting for the sandbox to start");
  }

  private async create(
    record: SandboxRecord,
    input: EnsureInput,
    tier: ReturnType<typeof resolveTier>,
    env: Record<string, string>,
  ): Promise<EnsureResult> {
    const started = this.now().getTime();
    const controller = new AbortController();
    const timeoutMs = this.config.createTimeoutSec * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // L2: fetch the session's latest checkpoint first, so its runtime state is
    // in place before the runtime starts.
    let loaded = await this.loadCheckpoint(record);
    const base = {
      sandboxId: record.id,
      userId: record.userId,
      sessionId: record.sessionId,
      workspaceId: record.workspaceId,
      workspacePath: input.workspacePath,
      tier,
      runtime: this.config.runtime,
      env: this.credentials
        ? assertRuntimeEnvAllowed({ ...env, ...this.credentials.envFor(record) })
        : env,
    };
    const restoring = !!(loaded.checkpoint?.state || loaded.checkpoint?.providerState);
    const create = async (): Promise<ProviderInstance> => {
      if (!restoring) return this.provider.create(base, controller.signal);
      try {
        const instance = await this.provider.create(
          {
            ...base,
            initialState: loaded.checkpoint?.state ?? undefined,
            restoreState: loaded.checkpoint?.providerState ?? undefined,
          },
          controller.signal,
        );
        const startedFrom: LoadedCheckpoint | null = loaded.checkpoint?.providerState ? loaded.checkpoint : null;
        // The provider state the instance was started from is spent: AGS turns
        // the snapshot into the instance's disk and deletes it, whether or not
        // the instance becomes ready. The checkpoint must stop offering it, or
        // the next snapshot-less checkpoint stores a handle to nothing.
        if (startedFrom && this.checkpoints?.consume) {
          await this.checkpoints.consume(startedFrom).catch((error: unknown) => {
            this.log.warn("could not mark the restored checkpoint's provider state as used", {
              sandboxId: record.id,
              message: error instanceof Error ? error.message : String(error),
            });
          });
        }
        return instance;
      } catch (error) {
        if (controller.signal.aborted) throw error;
        // §5.3.3: a checkpoint that cannot be put back (its AGS snapshot was
        // deleted or is not ACTIVE, the provider cannot load runtime state)
        // must not lock the session out. Start fresh and report degraded.
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn("restoring the checkpoint failed; starting a fresh sandbox", { sandboxId: record.id, message });
        loaded = { checkpoint: null, error: `Restoring the checkpoint failed: ${message.slice(0, 300)}` };
        return this.provider.create(base, controller.signal);
      }
    };

    this.creatingControllers.set(record.id, controller);
    try {
      const instance = await Promise.race([
        create(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new SandboxProviderError(`Sandbox did not become ready within ${this.config.createTimeoutSec}s`));
          }, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      this.breaker.record(true);

      const nowIso = this.now().toISOString();
      const ready = await this.store.updateIfStatus(record.id, ["creating"], {
        status: "bound",
        statusDetail: null,
        providerRef: instance.providerRef,
        endpoint: instance.endpoint,
        readyAt: nowIso,
        lastActiveAt: nowIso,
        updatedAt: nowIso,
      });
      if (!ready) {
        await this.destroyQuietly(record.id, instance.providerRef);
        throw new SandboxNotFoundError("Sandbox was released while starting");
      }
      await this.event("created", record.id, record.userId, record.sessionId, {
        durationMs: this.now().getTime() - started,
        providerRef: instance.providerRef,
      });
      this.notifyStateChange(record.userId, "created");
      return this.finishRestore(ready, loaded);
    } catch (error) {
      clearTimeout(timer);
      const message = error instanceof Error ? error.message : String(error);
      const updated = await this.store.updateIfStatus(record.id, ["creating"], {
        status: "failed",
        statusDetail: message.slice(0, 500),
        updatedAt: this.now().toISOString(),
      });
      const cancelledByClose =
        error instanceof SandboxNotFoundError || (controller.signal.aborted && !updated);
      if (!cancelledByClose) {
        const { opened } = this.breaker.record(false);
        await this.event("create_failed", record.id, record.userId, record.sessionId, {
          durationMs: this.now().getTime() - started,
          error: message.slice(0, 500),
        });
        if (opened) {
          this.log.error("sandbox create failure rate above threshold; circuit opened", {
            cooldownSec: this.config.breaker.cooldownSec,
          });
          await this.event("circuit_open", null, null, null, { cooldownSec: this.config.breaker.cooldownSec });
        }
      }
      // Providers clean up after a failed create; sweep anything they left.
      await this.destroyQuietly(record.id);
      this.notifyStateChange(record.userId, "create_failed");
      this.notifySlotAvailable();
      if (error instanceof SandboxError) throw error;
      if (cancelledByClose) throw new SandboxNotFoundError("Sandbox was released while starting");
      throw new SandboxProviderError(`Sandbox creation failed: ${message}`, error);
    } finally {
      if (this.creatingControllers.get(record.id) === controller) {
        this.creatingControllers.delete(record.id);
      }
    }
  }

  private async resume(record: SandboxRecord, input?: EnsureInput, allowRetry = false): Promise<EnsureResult> {
    if (!this.provider.resume || !record.providerRef) {
      await this.markFailed(record, "provider cannot resume");
      if (input && allowRetry) return this.ensureOnce(input, false);
      throw new SandboxProviderError("This sandbox cannot be resumed");
    }
    try {
      const instance = await this.provider.resume(record.providerRef, this.config.runtime);
      this.breaker.record(true);
      const nowIso = this.now().toISOString();
      const ready = await this.store.updateIfStatus(record.id, ["creating"], {
        status: "bound",
        statusDetail: null,
        providerRef: instance.providerRef,
        endpoint: instance.endpoint,
        readyAt: nowIso,
        lastActiveAt: nowIso,
        updatedAt: nowIso,
      });
      if (!ready) {
        await this.destroyQuietly(record.id, instance.providerRef);
        throw new SandboxNotFoundError("Sandbox was released while resuming");
      }
      await this.event("resumed", record.id, record.userId, record.sessionId, null);
      this.notifyStateChange(record.userId, "resumed");
      return this.result(ready, false, "resumed");
    } catch (error) {
      if (error instanceof SandboxNotFoundError) throw error;
      await this.markFailed(record, `resume failed: ${error instanceof Error ? error.message : error}`);
      if (input && allowRetry) return this.ensureOnce(input, false);
      this.breaker.record(false);
      throw new SandboxProviderError("The paused sandbox could not be resumed", error);
    }
  }

  private async loadCheckpoint(
    record: SandboxRecord,
  ): Promise<{ checkpoint: LoadedCheckpoint | null; error: string | null }> {
    if (!this.checkpoints?.load) return { checkpoint: null, error: null };
    try {
      const checkpoint = await this.checkpoints.load({
        userId: record.userId,
        workspaceId: record.workspaceId,
        sessionId: record.sessionId,
      });
      return { checkpoint, error: null };
    } catch (error) {
      return { checkpoint: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Sandbox 需求 §5.3.3: a failed restore yields a usable but degraded sandbox, never a 500. */
  private async finishRestore(
    record: SandboxRecord,
    loaded: { checkpoint: LoadedCheckpoint | null; error: string | null },
  ): Promise<EnsureResult> {
    const { checkpoint } = loaded;
    if (!checkpoint && !loaded.error) return this.result(record, false, "fresh");

    let notes: string[] = [];
    if (loaded.error) {
      notes = [`The last checkpoint could not be loaded: ${loaded.error}`];
    } else if (checkpoint && this.checkpoints?.verify) {
      try {
        const check = await this.checkpoints.verify({ record, checkpoint });
        if (!check.ok) notes = check.notes.length ? check.notes : ["The restored working state is incomplete"];
      } catch (error) {
        notes = [`The restored working state could not be checked: ${error instanceof Error ? error.message : error}`];
      }
    }

    const checkpointId = checkpoint?.checkpointId ?? null;
    const degraded = notes.length > 0;
    const updated = await this.store.update(record.id, {
      lastCheckpointId: checkpointId ?? record.lastCheckpointId,
      statusDetail: degraded ? `${RESTORE_DEGRADED_PREFIX}${notes.join("; ")}`.slice(0, 1000) : null,
    });
    if (degraded) {
      this.log.warn("sandbox restored in degraded state", { sandboxId: record.id, checkpointId, notes });
      await this.event("checkpoint_failed", record.id, record.userId, record.sessionId, {
        phase: "restore",
        checkpointId,
        notes,
      });
    }
    return this.result(updated ?? record, false, degraded ? "degraded" : "restored", checkpointId, notes);
  }

  private async result(
    record: SandboxRecord,
    reused: boolean,
    runtimeStatus: EnsureResult["runtimeStatus"],
    checkpointId: string | null = record.lastCheckpointId,
    restoreNotes: string[] = [],
  ): Promise<EnsureResult> {
    if (!record.endpoint) throw new SandboxProviderError("Sandbox has no endpoint");
    const endpointHeaders =
      record.providerRef && this.provider.accessHeaders ? await this.provider.accessHeaders(record.providerRef) : {};
    return {
      sandboxId: record.id,
      status: record.status,
      endpoint: record.endpoint,
      runtimePin: record.runtimePin,
      reused,
      runtimeStatus,
      checkpointId,
      restoreNotes,
      endpointHeaders,
    };
  }

  /* ------------------------------------------------------- activity */

  /** Internal L1 export can run after the shutdown claim. Only the exact instance
   * being exported may supply a token, even if this session has been rebound. */
  async transcriptHeaders(
    source: Pick<SandboxRecord, "id" | "sessionId" | "endpoint" | "providerRef">,
    options?: { forceRefresh?: boolean },
  ): Promise<Record<string, string>> {
    const record = await this.store.get(source.id);
    if (!record || record.sessionId !== source.sessionId || record.endpoint !== source.endpoint ||
        record.providerRef !== source.providerRef ||
        !(ACTIVE_STATUSES.includes(record.status) || record.status === "pausing" || record.status === "releasing")) {
      throw new SandboxNotFoundError();
    }
    if (!record.providerRef || !this.provider.accessHeaders) return {};
    return this.provider.accessHeaders(record.providerRef, options);
  }

  /**
   * Fresh auth headers for a session's runtime endpoint (AGS tokens expire).
   * The Gateway calls this when the runtime answers 401/403.
   */
  async endpointHeaders(
    sessionId: string,
    userId?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<Record<string, string>> {
    const record = await this.store.findLiveBySession(sessionId);
    if (!record || (userId && record.userId !== userId) || !ACTIVE_STATUSES.includes(record.status)) {
      throw new SandboxNotFoundError();
    }
    if (!record.providerRef || !this.provider.accessHeaders) return {};
    return options
      ? this.provider.accessHeaders(record.providerRef, options)
      : this.provider.accessHeaders(record.providerRef);
  }

  /**
   * Basic-auth password the instance was started with, or null when this
   * provider cannot read one back. The Gateway uses it instead of the
   * process password, which may have been rotated since the instance was created.
   */
  async runtimePassword(providerRef: string): Promise<string | null> {
    if (!this.provider.runtimePassword) return null;
    return this.provider.runtimePassword(providerRef);
  }

  /** Gateway: a turn started. Busy sandboxes are never reaped as idle. */
  async markBusy(sessionId: string): Promise<void> {
    this.idleExports.delete(sessionId);
    await this.setActivity(sessionId, "busy");
  }

  /** Gateway: the turn finished; the idle TTL starts now. */
  async markIdle(sessionId: string): Promise<void> {
    const token = Symbol();
    this.idleExports.set(sessionId, token);
    try {
      await this.setActivity(sessionId, "bound", token);
    } finally {
      if (this.idleExports.get(sessionId) === token) this.idleExports.delete(sessionId);
    }
  }

  /**
   * Gateway: the turn it followed is over. A queued or newer prompt may have
   * started another turn in the same sandbox, and the turn may outlive the
   * Gateway's wait, so the runtime is asked before the sandbox counts as idle:
   * a sandbox that is paused for quota while its turn runs loses that turn.
   */
  async settleTurn(sessionId: string): Promise<void> {
    if (!this.isTurnRunning) return this.markIdle(sessionId);
    const record = await this.store.findLiveBySession(sessionId);
    if (!record || record.status !== "busy") return;
    if (!(await this.settleIfIdle(record))) {
      await this.store.update(record.id, { lastActiveAt: this.now().toISOString() });
    }
  }

  /** Busy sandboxes whose turn is already over go back to idle (the control plane restarted mid-turn, or gave up waiting). */
  async settleStaleBusy(): Promise<string[]> {
    const settled: string[] = [];
    if (!this.isTurnRunning) return settled;
    const grace = this.now().getTime() - BUSY_SETTLE_GRACE_MS;
    for (const record of await this.store.list(["busy"])) {
      // A turn that just started is still the Gateway's to settle.
      if (Date.parse(record.updatedAt) > grace) continue;
      if ((await this.turnRunning(record)) === false && (await this.settleIfIdle(record))) settled.push(record.id);
    }
    return settled;
  }

  /**
   * Makes a busy sandbox idle when its runtime runs no turn. The runtime is
   * asked again once the sandbox is idle: a prompt it accepted in between is a
   * new turn, and the sandbox goes back to busy at once. Without the second
   * question that turn could be lost to the next quota yield.
   */
  private async settleIfIdle(record: SandboxRecord): Promise<boolean> {
    if ((await this.turnRunning(record)) !== false) return false;
    // Through markIdle, not setActivity: the busy -> bound flip is only made for
    // the holder of the idle token markIdle mints, so that a second turn's
    // export cannot be mistaken for this one's.
    await this.markIdle(record.sessionId);
    const current = await this.store.findLiveBySession(record.sessionId);
    if (current?.status === "bound" && (await this.turnRunning(current)) === true) {
      this.log.info("a new turn started while the sandbox was made idle", { sandboxId: record.id, sessionId: record.sessionId });
      await this.setActivity(record.sessionId, "busy");
    }
    return true;
  }

  private async turnRunning(record: SandboxRecord): Promise<boolean | null> {
    try {
      return (await this.isTurnRunning!(record)) ?? null;
    } catch (error) {
      this.log.warn("could not ask whether a turn is still running", {
        sandboxId: record.id,
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** Gateway: traffic seen for the session; pushes the idle deadline out. */
  async touch(sessionId: string): Promise<void> {
    const record = await this.store.findLiveBySession(sessionId);
    if (!record || !ACTIVE_STATUSES.includes(record.status)) return;
    await this.store.update(record.id, { lastActiveAt: this.now().toISOString() });
  }

  /**
   * Whether the session currently has a running host (`creating`, `bound` or
   * `busy`). A `paused` host is NOT usable: opening such a conversation shows
   * its COS history and a "已休眠" host, and only `continue` (the user sending
   * a message or pressing 唤醒) resumes it. This is what keeps a conversation
   * that is merely opened from silently stealing another one's slot. When
   * `verifyAlive` is set on a running sandbox, probes the provider and marks
   * dead instances `failed` so callers see `cold`.
   */
  async hasUsableSandbox(
    sessionId: string,
    options: { verifyAlive?: boolean } = {},
  ): Promise<boolean> {
    const record = await this.store.findLiveBySession(sessionId);
    if (
      !record ||
      !ACTIVE_STATUSES.includes(record.status) ||
      this.stopping.has(record.id) ||
      record.statusDetail === "pausing" ||
      record.statusDetail === "releasing"
    ) {
      return false;
    }
    if (
      options.verifyAlive &&
      (record.status === "bound" || record.status === "busy") &&
      record.providerRef
    ) {
      const alive = await this.provider.isAlive(record.providerRef, record.endpoint);
      if (!alive) {
        await this.markFailed(record, "runtime not answering on check");
        return false;
      }
    }
    return true;
  }

  /**
   * Why the session's live sandbox runs without the state of its last
   * checkpoint, for the user who is about to continue in it. Null when the
   * sandbox was started fresh by design, restored, or has no live record.
   */
  async restoreNotice(sessionId: string): Promise<string | null> {
    const record = await this.store.findLiveBySession(sessionId);
    const detail = record?.statusDetail;
    return detail?.startsWith(RESTORE_DEGRADED_PREFIX) ? detail.slice(RESTORE_DEGRADED_PREFIX.length) : null;
  }

  /** Gateway: mark the session's sandbox `failed` if a live probe confirms it is dead. */
  async reportUnreachable(sessionId: string): Promise<boolean> {
    return !(await this.hasUsableSandbox(sessionId, { verifyAlive: true }));
  }

  private async setActivity(sessionId: string, status: "busy" | "bound", idleToken?: symbol): Promise<void> {
    if (status === "busy") {
      const updated = await this.store.withGlobalLock("slot_alloc", async () => {
        const current = await this.store.findLiveBySession(sessionId);
        if (!current || (current.status !== "bound" && current.status !== "busy")) return { kind: "none" as const };
        if (this.stopping.has(current.id) || current.statusDetail === "pausing" || current.statusDetail === "releasing") return { kind: "none" as const };
        const nowIso = this.now().toISOString();
        if (current.status === "busy") {
          await this.store.updateIfStatus(current.id, ["busy"], { lastActiveAt: nowIso });
          return { kind: "same" as const };
        }
        const flipped = await this.store.updateIfStatus(current.id, ["bound"], {
          status: "busy",
          lastActiveAt: nowIso,
          updatedAt: nowIso,
        });
        return flipped ? { kind: "flipped" as const, record: flipped } : { kind: "none" as const };
      });
      if (updated.kind === "flipped") {
        await this.event("busy", updated.record.id, updated.record.userId, updated.record.sessionId, null);
        this.notifyStateChange(updated.record.userId, "busy");
      }
      return;
    }

    const record = await this.store.findLiveBySession(sessionId);
    if (!record || (record.status !== "bound" && record.status !== "busy")) return;
    if (record.status === "bound") {
      await this.store.updateIfStatus(record.id, ["bound"], { lastActiveAt: this.now().toISOString() });
      return;
    }
    // Sync L1 transcript BEFORE flipping busy -> bound so a concurrent queued
    // `continue` cannot pick this sandbox for `quota_yield` pause mid-export.
    await this.runIdle(record);
    const nowIso = this.now().toISOString();
    const updated = await this.store.withGlobalLock("slot_alloc", async () => {
      // The status can still be busy for a *different* turn after the L1 write.
      if (!idleToken || this.idleExports.get(sessionId) !== idleToken) return null;
      return this.store.updateIfStatus(record.id, ["busy"], {
        status: "bound",
        lastActiveAt: nowIso,
        updatedAt: nowIso,
      });
    });
    if (!updated) return;
    await this.event("idle", updated.id, updated.userId, updated.sessionId, null);
    this.notifyStateChange(updated.userId, "idle");
    this.notifySlotAvailable();
  }

  /* ------------------------------------------------------- release */

  /**
   * Checkpoint (L2), then destroy. A failed checkpoint keeps the instance
   * alive and throws SandboxCheckpointError unless `force` is set
   * (Sandbox 需求 §10.3: no reclaim without checkpoint).
   */
  async release(input: ReleaseInput): Promise<ReleaseResult> {
    return this.releaseInternal(input, false);
  }

  private async releaseInternal(input: ReleaseInput, skipCheckpoint: boolean): Promise<ReleaseResult> {
    let record = await this.findForRelease(input);
    const skipSave = skipCheckpoint || input.reason === "session_closed";
    const committedUpfront = skipSave || input.force === true || !this.checkpoints;
    let markedReleasing = false;

    const markReleasing = async () => {
      if (markedReleasing) return;
      // Checkpointing may take seconds. Claim the current row before touching the
      // provider, including when a different API replica completed creation.
      record = await this.store.withGlobalLock("slot_alloc", async () => {
        const latest = await this.store.get(record.id);
        if (!latest || !LIVE_STATUSES.includes(latest.status)) throw new SandboxNotFoundError();
        this.assertStable(latest);
        if (input.reason === "quota_yield" && latest.status !== "bound") throw new QuotaYieldAbortedError();
        const claimed = await this.store.updateIfStatus(record.id, [latest.status], {
          status: "releasing",
          statusDetail: "releasing",
          updatedAt: this.now().toISOString(),
        });
        if (!claimed) throw new SandboxError("Sandbox state changed", "sandbox_busy", 409);
        return latest;
      });
      markedReleasing = true;
      this.stopping.set(record.id, "terminated");
      this.notifyStateChange(record.userId, "releasing");
    };

    let nowIso: string;
    let checkpointId: string | null = null;
    try {
      if (committedUpfront) {
        await markReleasing();
      }
      checkpointId = skipSave
        ? null
        : await this.checkpointGate(record, input.reason, input.force === true);
      if (!committedUpfront) {
        await markReleasing();
      }
      if (input.reason !== "session_closed") {
        await this.runBeforeRelease(record, input.reason, { terminal: true });
      }

      if (record.status === "creating") {
        this.creatingControllers.get(record.id)?.abort();
        nowIso = this.now().toISOString();
        const terminatedCreate = await this.store.updateIfStatus(record.id, ["releasing"], {
          status: "terminated",
          statusDetail: null,
          releasedAt: nowIso,
          releaseReason: input.reason,
          lastCheckpointId: checkpointId ?? record.lastCheckpointId,
          lastCheckpointAt: checkpointId ? nowIso : record.lastCheckpointAt,
          updatedAt: nowIso,
        });
        if (terminatedCreate) {
          if (record.providerRef) await this.destroyQuietly(record.id, record.providerRef);
          await this.event("released", record.id, record.userId, record.sessionId, { reason: input.reason, force: !!input.force }, this.coreSeconds(record, nowIso));
          await this.forgetCheckpoints(record, input.reason);
          this.notifyStateChange(record.userId, "released");
          this.notifySlotAvailable();
          return { sandboxId: record.id, status: "terminated", checkpointId };
        }
        const refreshed = await this.store.get(record.id);
        if (!refreshed || refreshed.status === "terminated") {
          return { sandboxId: record.id, status: "terminated", checkpointId: refreshed?.lastCheckpointId ?? checkpointId };
        }
        record = refreshed;
      }

      if (record.providerRef) {
        try {
          await this.provider.destroy(record.providerRef);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await this.event("release_failed", record.id, record.userId, record.sessionId, {
            reason: input.reason,
            error: message.slice(0, 500),
          });
          throw new SandboxProviderError(`Could not release the sandbox: ${message}`, error);
        }
      }

      nowIso = this.now().toISOString();
      await this.store.updateIfStatus(record.id, ["releasing"], {
        status: "terminated",
        statusDetail: null,
        releasedAt: nowIso,
        releaseReason: input.reason,
        lastCheckpointId: checkpointId ?? record.lastCheckpointId,
        lastCheckpointAt: checkpointId ? nowIso : record.lastCheckpointAt,
        updatedAt: nowIso,
      });
    } catch (error) {
      if (markedReleasing) {
        await this.store
          .updateIfStatus(record.id, ["releasing"], { status: record.status, statusDetail: record.statusDetail, updatedAt: this.now().toISOString() })
          .catch(() => undefined);
        this.notifyStateChange(record.userId, "release_failed");
      }
      throw error;
    } finally {
      if (this.stopping.get(record.id) === "terminated") this.stopping.delete(record.id);
    }
    await this.event("released", record.id, record.userId, record.sessionId, { reason: input.reason, force: !!input.force }, this.coreSeconds(record, nowIso));
    await this.forgetCheckpoints(record, input.reason);
    this.notifyStateChange(record.userId, "released");
    this.notifySlotAvailable();
    return { sandboxId: record.id, status: "terminated", checkpointId };
  }

  /**
   * After a release the session can never resume from: hand the checkpoint
   * implementation its own cleanup. Without this the checkpoint taken by the
   * very last release keeps its AGS snapshot forever, because `dropState` only
   * fires when a newer checkpoint supersedes an older one — and the quota is 10
   * per account, so a few dozen closed sessions wedge every new sandbox.
   * Never fails the release: the sandbox is already gone by now.
   */
  /**
   * Free the provider state a session's newest checkpoint still holds, without
   * going through a release. Session deletion needs this: a sandbox released
   * earlier with `user` keeps its checkpoint on purpose (the session can resume
   * from it), so when the session itself goes away there is no sandbox left for
   * `release` to find — and nothing would ever free the AGS snapshot.
   */
  async forgetSessionCheckpoint(target: CheckpointTarget): Promise<void> {
    if (!this.checkpoints?.forget) return;
    await this.checkpoints.forget(target);
  }

  private async forgetCheckpoints(record: SandboxRecord, reason: ReleaseReason): Promise<void> {
    if (reason !== "session_closed" && reason !== "orphan" && reason !== "paused_ttl") return;
    if (!this.checkpoints?.forget) return;
    try {
      await this.checkpoints.forget({
        userId: record.userId,
        workspaceId: record.workspaceId,
        sessionId: record.sessionId,
      });
    } catch (error) {
      this.log.warn("could not free the closed session's checkpoint state", {
        sandboxId: record.id,
        sessionId: record.sessionId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Checkpoint, then stop the instance but keep its disk for a quick resume. */
  async pause(input: ReleaseInput): Promise<ReleaseResult> {
    if (input.sandboxId && this.reclaiming.has(input.sandboxId)) {
      await this.reclaiming.get(input.sandboxId);
    }
    return this.pauseInternal(input, false);
  }

  private async pauseInternal(input: ReleaseInput, skipCheckpoint: boolean): Promise<ReleaseResult> {
    if (!this.provider.pause) {
      throw new SandboxError(`Provider ${this.provider.name} cannot pause`, "sandbox_pause_unsupported", 409);
    }
    const record = await this.findForRelease(input);
    if (record.status === "paused") {
      return { sandboxId: record.id, status: "paused", checkpointId: record.lastCheckpointId };
    }
    const checkpointId = skipCheckpoint
      ? null
      : // The paused instance keeps its disk and resume starts that same instance,
        // so a provider snapshot here would only eat the account's snapshot quota.
        await this.checkpointGate(record, input.reason, input.force === true, false);
    await this.runBeforeRelease(record, input.reason);
    if (!record.providerRef) throw new SandboxProviderError("Sandbox has no provider instance");

    const allowedForPause: readonly SandboxStatus[] =
      input.reason === "quota_yield" || input.reason === "user" ? ["bound"] : ["bound", "busy"];
    const gate = await this.store.withGlobalLock("slot_alloc", async () => {
      const latest = await this.store.get(record.id);
      if (!latest || latest.status === "paused") {
        return { kind: "already_paused" as const, checkpointId: latest?.lastCheckpointId ?? checkpointId };
      }
      if (!LIVE_STATUSES.includes(latest.status)) {
        throw new SandboxNotFoundError("Sandbox was already released");
      }
      this.assertStable(latest);
      if ((input.reason === "quota_yield" || input.reason === "user") && latest.status !== "bound") {
        if (input.reason === "quota_yield") throw new QuotaYieldAbortedError();
        throw new SandboxError("The host is running a turn. Stop it or release the host.", "sandbox_busy", 409);
      }
      if (!allowedForPause.includes(latest.status)) {
        return { kind: "skip" as const, record: latest };
      }
      const claimed = await this.store.updateIfStatus(record.id, [latest.status], {
        status: "pausing",
        statusDetail: "pausing",
        updatedAt: this.now().toISOString(),
      });
      if (!claimed) throw new SandboxError("Sandbox state changed", "sandbox_busy", 409);
      this.stopping.set(record.id, "paused");
      return { kind: "proceed" as const, record: latest };
    });

    if (gate.kind === "already_paused") {
      return { sandboxId: record.id, status: "paused", checkpointId: gate.checkpointId };
    }
    if (gate.kind === "skip") {
      return { sandboxId: record.id, status: "paused", checkpointId };
    }

    this.notifyStateChange(record.userId, "pausing");
    let nowIso: string;
    try {
      await this.provider.pause(gate.record.providerRef ?? record.providerRef);
      nowIso = this.now().toISOString();
      await this.store.updateIfStatus(record.id, ["pausing"], {
        status: "paused",
        statusDetail: null,
        endpoint: null,
        lastCheckpointId: checkpointId ?? record.lastCheckpointId,
        lastCheckpointAt: checkpointId ? nowIso : record.lastCheckpointAt,
        updatedAt: nowIso,
      });
    } catch (error) {
      await this.store
        .updateIfStatus(record.id, ["pausing"], { status: gate.record.status, statusDetail: gate.record.statusDetail, updatedAt: this.now().toISOString() })
        .catch(() => undefined);
      this.notifyStateChange(record.userId, "pause_failed");
      throw error;
    } finally {
      if (this.stopping.get(record.id) === "paused") this.stopping.delete(record.id);
    }
    await this.event("paused", record.id, record.userId, record.sessionId, { reason: input.reason }, this.coreSeconds(record, nowIso));
    this.notifyStateChange(record.userId, "paused");
    this.notifySlotAvailable();
    return { sandboxId: record.id, status: "paused", checkpointId };
  }

  /** User/manual checkpoint without releasing (POST …/checkpoint). */
  async checkpoint(input: { sessionId: string; userId?: string }): Promise<{ checkpointId: string }> {
    const record = await this.findForRelease({ sessionId: input.sessionId, userId: input.userId, reason: "user" });
    if (!this.checkpoints) {
      throw new SandboxError("Checkpoints are not configured", "sandbox_checkpoint_unavailable", 409);
    }
    try {
      const { checkpointId } = await this.checkpoints.checkpoint({ record, reason: "user" });
      const nowIso = this.now().toISOString();
      await this.store.update(record.id, { lastCheckpointId: checkpointId, lastCheckpointAt: nowIso, updatedAt: nowIso });
      await this.event("checkpoint_ok", record.id, record.userId, record.sessionId, { checkpointId, reason: "user" });
      return { checkpointId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.event("checkpoint_failed", record.id, record.userId, record.sessionId, { phase: "checkpoint", reason: "user", error: message.slice(0, 500) });
      throw new SandboxCheckpointError(`Checkpoint failed: ${message}`, error);
    }
  }

  /* ------------------------------------------------ sandbox tools API */

  /** Run a command inside the session's sandbox (Sandbox 需求 §8.1 `exec`). */
  async exec(
    sessionId: string,
    command: string[],
    options: { input?: Buffer; timeoutMs?: number; userId?: string } = {},
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
    const record = await this.requireLive(sessionId, options.userId);
    return this.provider.exec!(record.providerRef!, command, {
      input: options.input,
      timeoutMs: options.timeoutMs,
    });
  }

  /** Read a file from the sandbox as bytes; paths are absolute and `..` is rejected. */
  async readFile(sessionId: string, filePath: string, options: { userId?: string; timeoutMs?: number } = {}): Promise<Buffer> {
    this.assertSandboxPath(filePath);
    const result = await this.exec(
      sessionId,
      ["sh", "-c", 'base64 -w0 -- "$1"', "sh", filePath],
      { userId: options.userId, timeoutMs: options.timeoutMs ?? 30_000 },
    );
    if (result.exitCode !== 0) {
      throw new SandboxError(`readFile failed: ${result.stderr.trim().slice(0, 300)}`, "sandbox_read_failed", 502);
    }
    return Buffer.from(result.stdout.toString("utf8").trim(), "base64");
  }

  /**
   * Write bytes to a sandbox file, creating parent directories. The payload
   * travels in WRITE_CHUNK_BYTES pieces: the first truncates the file, the rest
   * append, so a file larger than one argv entry still arrives whole.
   */
  async writeFile(
    sessionId: string,
    filePath: string,
    data: Buffer | string,
    options: { userId?: string; timeoutMs?: number } = {},
  ): Promise<void> {
    this.assertSandboxPath(filePath);
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    if (body.length > WRITE_MAX_BYTES) {
      throw new SandboxError(
        `writeFile is limited to ${WRITE_MAX_BYTES / (1024 * 1024)} MiB per file`,
        "sandbox_file_too_large",
        413,
      );
    }
    const timeoutMs = options.timeoutMs ?? 30_000;
    // An empty file still needs the one call that creates it.
    const offsets = body.length === 0 ? [0] : [];
    for (let offset = 0; offset < body.length; offset += WRITE_CHUNK_BYTES) offsets.push(offset);
    for (const offset of offsets) {
      const chunk = body.subarray(offset, offset + WRITE_CHUNK_BYTES);
      const script =
        offset === 0
          ? 'mkdir -p -- "$(dirname -- "$1")" && printf %s "$2" | base64 -d > "$1"'
          : 'printf %s "$2" | base64 -d >> "$1"';
      const result = await this.exec(
        sessionId,
        ["sh", "-c", script, "sh", filePath, chunk.toString("base64")],
        { userId: options.userId, timeoutMs },
      );
      if (result.exitCode !== 0) {
        throw new SandboxError(`writeFile failed: ${result.stderr.trim().slice(0, 300)}`, "sandbox_write_failed", 502);
      }
    }
  }

  /** List one directory (not recursive), returning name/type/size. */
  async listDirectory(
    sessionId: string,
    dirPath: string,
    options: { userId?: string; timeoutMs?: number } = {},
  ): Promise<Array<{ name: string; path: string; type: "file" | "dir" | "other"; size: number }>> {
    this.assertSandboxPath(dirPath);
    const script = [
      'cd "$1" || exit 3',
      'for f in * .[!.]*; do',
      '  [ -e "$f" ] || continue',
      '  if [ -d "$f" ]; then t=dir; s=0;',
      '  elif [ -f "$f" ]; then t=file; s=$(stat -c %s -- "$f" 2>/dev/null || echo 0);',
      '  else t=other; s=0; fi',
      '  printf "%s\\t%s\\t%s\\n" "$t" "$s" "$f"',
      'done',
    ].join("\n");
    const result = await this.exec(
      sessionId,
      ["sh", "-c", script, "sh", dirPath],
      { userId: options.userId, timeoutMs: options.timeoutMs ?? 30_000 },
    );
    if (result.exitCode === 3) throw new SandboxError(`directory not found: ${dirPath}`, "sandbox_path_not_found", 404);
    if (result.exitCode !== 0) {
      throw new SandboxError(`listDirectory failed: ${result.stderr.trim().slice(0, 300)}`, "sandbox_list_failed", 502);
    }
    return result.stdout
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [type, size, ...name] = line.split("\t");
        const normalized = type === "file" || type === "dir" ? type : "other";
        return {
          name: name.join("\t"),
          path: `${dirPath.replace(/\/+$/, "")}/${name.join("\t")}`,
          type: normalized as "file" | "dir" | "other",
          size: Number(size) || 0,
        };
      });
  }

  /** Recursive grep inside a directory; returns grep's `path:line:text` output. */
  async grep(
    sessionId: string,
    pattern: string,
    dirPath = ".",
    options: { userId?: string; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<string> {
    this.assertSandboxPath(dirPath, true);
    const result = await this.exec(
      sessionId,
      ["sh", "-c", 'cd "$1" || exit 3; grep -R -n -I -E -- "$2" .', "sh", dirPath, pattern],
      { userId: options.userId, timeoutMs: options.timeoutMs ?? 60_000 },
    );
    if (result.exitCode === 3) throw new SandboxError(`directory not found: ${dirPath}`, "sandbox_path_not_found", 404);
    // grep exits 1 when nothing matched; that is a successful empty result.
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new SandboxError(`grep failed: ${result.stderr.trim().slice(0, 300)}`, "sandbox_grep_failed", 502);
    }
    const text = result.stdout.toString("utf8");
    const max = options.maxBytes ?? 1024 * 1024;
    return text.length > max ? text.slice(0, max) : text;
  }

  private assertSandboxPath(value: string, allowRelative = false): void {
    if ((!allowRelative && !value.startsWith("/")) || value.split("/").includes("..") || value.includes("\0")) {
      throw new SandboxError(`invalid sandbox path: ${value}`, "sandbox_bad_path", 400);
    }
  }

  private async requireLive(sessionId: string, userId?: string): Promise<SandboxRecord> {
    const record = await this.store.findLiveBySession(sessionId);
    if (!record || (userId && record.userId !== userId)) throw new SandboxNotFoundError();
    if (record.status !== "bound" && record.status !== "busy") {
      throw new SandboxError("sandbox is not running", "sandbox_not_running", 409);
    }
    if (!record.providerRef) throw new SandboxProviderError("Sandbox has no provider instance");
    if (!this.provider.exec) {
      throw new SandboxError(`provider ${this.provider.name} cannot run commands`, "sandbox_exec_unavailable", 409);
    }
    return record;
  }

  private async findForRelease(input: ReleaseInput): Promise<SandboxRecord> {
    let record: SandboxRecord | null = null;
    if (input.sandboxId) record = await this.store.get(input.sandboxId);
    else if (input.sessionId) record = await this.store.findLiveBySession(input.sessionId);
    else throw new SandboxError("sessionId or sandboxId is required", "sandbox_bad_request", 400);

    // Do not reveal other users' sandboxes.
    if (!record || (input.userId && record.userId !== input.userId)) throw new SandboxNotFoundError();
    if (!LIVE_STATUSES.includes(record.status)) throw new SandboxNotFoundError("Sandbox is already released");
    this.assertStable(record);
    if (record.status === "creating" && !input.force && input.reason !== "session_closed") {
      throw new SandboxError("The sandbox is still starting; try again shortly", "sandbox_starting", 409);
    }
    return record;
  }

  private async checkpointGate(
    record: SandboxRecord,
    reason: ReleaseReason,
    force: boolean,
    providerSnapshot = true,
  ): Promise<string | null> {
    const hasRuntime = !!record.providerRef && record.status !== "paused" && record.status !== "creating";
    if (!hasRuntime) return null;
    if (!this.checkpoints) {
      await this.event("checkpoint_skipped", record.id, record.userId, record.sessionId, {
        reason,
        why: "no checkpoint hooks configured",
      });
      return null;
    }
    try {
      const { checkpointId } = await this.checkpoints.checkpoint({ record, reason: "pre_reclaim", providerSnapshot });
      await this.event("checkpoint_ok", record.id, record.userId, record.sessionId, { checkpointId, reason });
      return checkpointId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.event("checkpoint_failed", record.id, record.userId, record.sessionId, {
        phase: "checkpoint",
        reason,
        force,
        error: message.slice(0, 500),
      });
      this.log.error("checkpoint before reclaim failed", { sandboxId: record.id, reason, force, message });
      if (!force) {
        throw new SandboxCheckpointError(
          "The sandbox was kept because its checkpoint failed. Retry, or force the release.",
          error,
        );
      }
      return null;
    }
  }

  private async runBeforeRelease(
    record: SandboxRecord,
    reason: ReleaseReason,
    options?: { terminal: true },
  ): Promise<void> {
    if (!this.onBeforeRelease) return;
    try {
      await (options ? this.onBeforeRelease(record, reason, options) : this.onBeforeRelease(record, reason));
    } catch (error) {
      this.log.warn("before-release hook failed", {
        sandboxId: record.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runIdle(record: SandboxRecord): Promise<void> {
    if (!this.onIdle) return;
    try {
      await this.onIdle(record);
    } catch (error) {
      this.log.warn("idle hook failed", {
        sandboxId: record.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /* --------------------------------------------------- maintenance */

  /**
   * Release sandboxes idle longer than the TTL and fail creates that never
   * finished (e.g. the creating process died). Call on a timer.
   */
  async reapIdle(): Promise<ReapSummary> {
    const summary: ReapSummary = { released: [], failed: [], staleCreatesFailed: [], pausedReleased: [] };
    const now = this.now().getTime();
    const idleCutoff = now - this.config.idleTtlSec * 1000;
    // A busy sandbox gets four times the idle time before its runtime is asked.
    const busyCutoff = now - this.config.idleTtlSec * 4 * 1000;
    const createCutoff = now - this.config.createTimeoutSec * 2 * 1000;
    const pausedCutoff = now - this.config.pausedTtlSec * 1000;

    for (const record of await this.store.list(ACTIVE_STATUSES)) {
      const lastActive = Date.parse(record.lastActiveAt);
      if (record.status === "creating") {
        if (Date.parse(record.updatedAt) < createCutoff) {
          await this.markFailed(record, "create never finished");
          summary.staleCreatesFailed.push(record.id);
        }
        continue;
      }
      // A busy sandbox is never paused here while its runtime vouches for a
      // running turn, however long the turn takes. When the runtime answers
      // that no turn runs, the sandbox is left to the settle above unless it
      // has been silent for four times the idle time, as it is when there is
      // no way to ask at all. When the runtime cannot be asked (slow, or
      // stopped mid-turn), the plain idle time is enough: pausing keeps its
      // disk, and a slot held by a sandbox that answers nothing is lost to the
      // user meanwhile.
      let silentEnough = idleCutoff;
      if (record.status === "busy") {
        silentEnough = busyCutoff;
        if (this.isTurnRunning) {
          const answer = await this.turnRunning(record);
          if (answer === true) {
            await this.store.update(record.id, { lastActiveAt: new Date(now).toISOString() });
            continue;
          }
          if (answer === null) silentEnough = idleCutoff;
        }
      }
      if (lastActive >= silentEnough) continue;
      try {
        await this.reclaimForSystem(record, "idle_ttl");
        summary.released.push(record.id);
      } catch (error) {
        summary.failed.push({ sandboxId: record.id, error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Second level: a paused sandbox still holds an AGS instance *and* the
    // snapshot its checkpoint points at. `idle_ttl` only moves a sandbox into
    // `paused`, so without this nothing ever reclaims it and the per-account
    // quotas (20 instances / 10 snapshots) fill up with abandoned sessions.
    for (const record of await this.store.list(["paused"])) {
      if (Date.parse(record.lastActiveAt) >= pausedCutoff) continue;
      try {
        await this.release({ sandboxId: record.id, reason: "paused_ttl" });
        summary.pausedReleased.push(record.id);
      } catch (error) {
        summary.failed.push({ sandboxId: record.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return summary;
  }

  /**
   * Make provider state and the database agree: destroy instances the
   * database does not know about, and mark records whose instance vanished as
   * failed so their quota slot is freed (Sandbox 需求 §9.2 P8).
   */
  async reconcile(): Promise<ReconcileSummary> {
    const locked = await this.store.tryGlobalLock("reconcile", async () => {
      const summary: ReconcileSummary = { orphansDestroyed: [], markedFailed: [] };
      // Rows are reserved before provider creation. Reading them first prevents
      // a concurrent bind from looking like a disappeared instance.
      const records = await this.store.list(LIVE_STATUSES);
      const liveInstances = await this.provider.list();
      const byId = new Map(records.map((r) => [r.id, r]));
      const boundRefs = new Set(records.map((r) => r.providerRef));
      const liveRefs = new Set(liveInstances.map((i) => i.providerRef));
      const nowMs = this.now().getTime();

      for (const instance of liveInstances) {
        const record = instance.sandboxId ? byId.get(instance.sandboxId) : undefined;
        if (record || boundRefs.has(instance.providerRef)) continue;
        if (this.provider.name === "ags") {
          if (!instance.sandboxId || instance.controlPlane !== this.store.controlPlane ||
              !instance.createdAt || !Number.isFinite(Date.parse(instance.createdAt))) continue;
        }
        if (instance.createdAt) {
          const createdMs = Date.parse(instance.createdAt);
          if (Number.isFinite(createdMs) && nowMs - createdMs < ORPHAN_GRACE_MS) {
            continue;
          }
        }
        try {
          // Creation may have raced the two scans, even beyond the grace period.
          if (instance.sandboxId) {
            const latest = await this.store.get(instance.sandboxId);
            if (latest && (LIVE_STATUSES.includes(latest.status) ||
                (latest.providerRef && latest.providerRef !== instance.providerRef))) continue;
          }
          await this.provider.destroy(instance.providerRef);
          summary.orphansDestroyed.push(instance.providerRef);
          await this.event("orphan_destroyed", instance.sandboxId, null, null, { providerRef: instance.providerRef });
        } catch (error) {
          this.log.warn("could not destroy orphan sandbox", {
            providerRef: instance.providerRef,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      for (const record of records) {
        if (record.status === "pausing" || record.status === "releasing") {
          // Give slow checkpoints time to finish. Recover abandoned claims after
          // a control-plane crash, without making an uncertain runtime reusable.
          if (nowMs - Date.parse(record.updatedAt) > 600_000) await this.markFailed(record, "shutdown timed out");
          continue;
        }
        if (record.status === "creating" || !record.providerRef) continue;
        if (!liveRefs.has(record.providerRef)) {
          await this.markFailed(record, "instance disappeared", false);
          summary.markedFailed.push(record.id);
        }
      }
      return summary;
    });
    return locked.ran ? locked.value : { orphansDestroyed: [], markedFailed: [] };
  }

  /**
   * Checkpoint idle (bound) sandboxes whose last checkpoint is older than
   * SANDBOX_CHECKPOINT_INTERVAL_SEC. Busy sandboxes are skipped: their runtime
   * state is changing mid-turn. Disabled when the interval is 0.
   */
  async periodicCheckpoints(): Promise<{ checkpointed: string[]; failed: string[] }> {
    const summary = { checkpointed: [] as string[], failed: [] as string[] };
    const interval = this.config.checkpointIntervalSec;
    const hooks = this.checkpoints;
    if (!interval || !hooks) return summary;
    const cutoff = this.now().getTime() - interval * 1000;

    for (const record of await this.store.list(["bound"])) {
      const last = Date.parse(record.lastCheckpointAt ?? record.readyAt ?? record.createdAt);
      if (last >= cutoff || !record.providerRef) continue;
      try {
        const { checkpointId } = await hooks.checkpoint({ record, reason: "periodic" });
        const nowIso = this.now().toISOString();
        await this.store.update(record.id, { lastCheckpointId: checkpointId, lastCheckpointAt: nowIso });
        await this.event("checkpoint_ok", record.id, record.userId, record.sessionId, { checkpointId, reason: "periodic" });
        summary.checkpointed.push(record.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.event("checkpoint_failed", record.id, record.userId, record.sessionId, {
          phase: "checkpoint",
          reason: "periodic",
          error: message.slice(0, 500),
        });
        this.log.warn("periodic checkpoint failed", { sandboxId: record.id, message });
        summary.failed.push(record.id);
      }
    }
    return summary;
  }

  /**
   * One maintenance pass: periodic checkpoints, idle reclaim and (optionally)
   * orphan reconciliation. Only one app instance runs a pass at a time;
   * the others return `{ ran: false }`.
   */
  async runMaintenance(options: { reconcile?: boolean } = {}): Promise<
    | { ran: false }
    | { ran: true; checkpoints: { checkpointed: string[]; failed: string[] }; reap: ReapSummary; reconcile: ReconcileSummary | null }
  > {
    const result = await this.store.tryGlobalLock("maintenance", async () => {
      if (this.provider.reclaimSnapshots) {
        try {
          await this.provider.reclaimSnapshots();
        } catch (error) {
          this.log.warn("snapshot reclaim failed", {
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await this.settleStaleBusy();
      const checkpoints = await this.periodicCheckpoints();
      const reap = await this.reapIdle();
      const reconcile = options.reconcile ? await this.reconcile() : null;
      return { checkpoints, reap, reconcile };
    });
    if (!result.ran) return { ran: false };
    const { checkpoints, reap, reconcile } = result.value;
    const changed =
      checkpoints.checkpointed.length + checkpoints.failed.length + reap.released.length + reap.failed.length +
      reap.staleCreatesFailed.length + (reconcile ? reconcile.orphansDestroyed.length + reconcile.markedFailed.length : 0);
    if (changed > 0) {
      await this.event("maintenance", null, null, null, {
        checkpointed: checkpoints.checkpointed.length,
        checkpointFailed: checkpoints.failed,
        reclaimed: reap.released.length,
        reclaimFailed: reap.failed,
        staleCreates: reap.staleCreatesFailed.length,
        orphansDestroyed: reconcile?.orphansDestroyed.length ?? 0,
        markedFailed: reconcile?.markedFailed.length ?? 0,
      });
    }
    return { ran: true, checkpoints, reap, reconcile };
  }

  /**
   * Why this sandbox's credentials no longer work, or null. A sandbox created
   * before per-sandbox credentials (null key id) still carries platform keys
   * and is replaced as well.
   */
  private credentialsStale(record: SandboxRecord): string | null {
    if (!this.credentials) return null;
    if ((record.credentialKeyId ?? null) !== this.credentials.keyId) return "credentials from other platform keys";
    const ttlMs = this.credentials.ttlSec * 1000;
    // Replace a little early, so a turn that starts now does not run out mid-way.
    const marginMs = Math.min(10 * 60 * 1000, ttlMs / 10);
    if (credentialsExpireAt(record.createdAt, this.credentials.ttlSec) - marginMs <= this.now().getTime()) {
      return "credentials expired";
    }
    return null;
  }

  /**
   * Put a sandbox with dead credentials away so a fresh one can restore its
   * checkpoint. A running one goes through the normal release (checkpoint,
   * L1 export); a checkpoint that fails cannot keep it, because without
   * working credentials the session cannot talk to the model at all.
   */
  /**
   * Releases every live sandbox of a user, checkpointing first where it can
   * (a sandbox whose checkpoint fails is released anyway). Their relay tokens
   * stop working with them, and a paused one can no longer be woken.
   * Returns how many were released.
   */
  async releaseAllForUser(userId: string, reason: ReleaseReason, why: string): Promise<number> {
    const records = await this.store.listByUser(userId, LIVE_STATUSES);
    for (const record of records) await this.retire(record, why, reason);
    return records.length;
  }

  private async retire(record: SandboxRecord, why: string, reason: ReleaseReason = "credentials_expired"): Promise<void> {
    this.log.warn("releasing a sandbox that may no longer run", { sandboxId: record.id, why, reason });
    if (record.status === "paused") {
      // Pausing already checkpointed it.
      if (record.providerRef) await this.destroyQuietly(record.id, record.providerRef);
      const nowIso = this.now().toISOString();
      await this.store.update(record.id, {
        status: "terminated",
        statusDetail: why,
        endpoint: null,
        releasedAt: nowIso,
        releaseReason: reason,
        updatedAt: nowIso,
      });
      await this.event("released", record.id, record.userId, record.sessionId, { reason, why });
      this.notifyStateChange(record.userId, "released");
      return;
    }
    const input: ReleaseInput = { sandboxId: record.id, userId: record.userId, reason };
    try {
      await this.release(input);
    } catch (error) {
      if (!(error instanceof SandboxCheckpointError)) {
        await this.markFailed(record, why);
        return;
      }
      await this.release({ ...input, force: true }).catch(() => this.markFailed(record, why));
    }
  }

  private async markFailed(record: SandboxRecord, why: string, destroy = true): Promise<void> {
    const nowIso = this.now().toISOString();
    const updated = await this.store.updateIfStatus(record.id, [record.status], {
      status: "failed",
      statusDetail: why,
      releasedAt: nowIso,
      endpoint: null,
      updatedAt: nowIso,
    });
    if (!updated) return;
    await this.event("marked_failed", record.id, record.userId, record.sessionId, { why }, this.coreSeconds(record, nowIso));
    if (destroy && record.providerRef) await this.destroyQuietly(record.id, record.providerRef);
    this.notifyStateChange(record.userId, "marked_failed");
    this.notifySlotAvailable();
  }

  private async destroyQuietly(sandboxId: string, providerRef?: string): Promise<void> {
    try {
      if (providerRef) {
        await this.provider.destroy(providerRef);
        return;
      }
      const leftovers = (await this.provider.list()).filter((i) =>
        i.sandboxId === sandboxId && (this.provider.name !== "ags" || i.controlPlane === this.store.controlPlane));
      for (const instance of leftovers) await this.provider.destroy(instance.providerRef);
    } catch (error) {
      this.log.warn("cleanup after failure did not complete; reconcile will retry", {
        sandboxId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /* ------------------------------------------------------- queries */

  /** GET /api/sandbox/me */
  get controlPlane() { return this.store.controlPlane; }

  listForUser(userId: string, scope: "local" | "account" = "local"): Promise<SandboxRecord[]> {
    return this.store.listByUser(userId, LIVE_STATUSES, scope);
  }

  /** Per-user active cap (creating + bound + busy). */
  get quotaLimit(): number {
    return this.config.maxPerUser;
  }

  /** Platform-wide active count and cap (aggregate numbers only; no tenant details). */
  async platformCapacity(): Promise<{ activeCount: number; limit: number; idleCount: number }> {
    const [activeCount, idleCount] = await Promise.all([
      this.store.countByStatus(ACTIVE_STATUSES),
      this.store.countByStatus(["bound"]),
    ]);
    return { activeCount, limit: this.config.maxInstances, idleCount };
  }

  /** The session's live host record (any of creating/bound/busy/paused), or null. */
  hostOf(sessionId: string): Promise<SandboxRecord | null> {
    return this.store.findLiveBySession(sessionId);
  }

  /** GET /api/sandbox/instances (admin) */
  listInstances(): Promise<SandboxRecord[]> {
    return this.store.list(LIVE_STATUSES);
  }

  async watermark(): Promise<Watermark> {
    const records = await this.store.list(LIVE_STATUSES);
    const byStatus: Record<string, number> = {};
    for (const r of records) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    return {
      byStatus,
      active: records.filter((r) => ACTIVE_STATUSES.includes(r.status)).length,
      maxInstances: this.config.maxInstances,
      maxPerUser: this.config.maxPerUser,
      breakerOpen: this.breaker.isOpen(),
      breakerRetryAfterSec: this.breaker.retryAfterSec(),
    };
  }

  /**
   * Core-seconds per user over a period (GET /api/sandbox/metering).
   * Counts finished run segments only (released / paused / failed).
   */
  async metering(filter: { userId?: string; since?: string; until?: string }): Promise<Array<{ userId: string; coreSeconds: number; coreHours: number }>> {
    const totals = new Map<string, number>();
    for (const event of await this.store.listEvents(filter)) {
      if (!event.userId || !event.coreSeconds) continue;
      totals.set(event.userId, (totals.get(event.userId) ?? 0) + event.coreSeconds);
    }
    return [...totals.entries()].map(([userId, coreSeconds]) => ({
      userId,
      coreSeconds,
      coreHours: Math.round((coreSeconds / 3600) * 1000) / 1000,
    }));
  }

  /* ------------------------------------------------------- helpers */

  private coreSeconds(record: SandboxRecord, endIso: string): number | null {
    const start = record.readyAt ? Date.parse(record.readyAt) : null;
    if (start === null || record.status === "paused") return null;
    const seconds = Math.max(0, (Date.parse(endIso) - start) / 1000);
    return Math.round(seconds * record.cpu);
  }

  private async event(
    type: SandboxEventType,
    instanceId: string | null,
    userId: string | null,
    sessionId: string | null,
    detail: Record<string, unknown> | null,
    coreSeconds: number | null = null,
  ): Promise<void> {
    const event: SandboxEvent = {
      id: this.newId("event"),
      instanceId,
      userId,
      sessionId,
      type,
      coreSeconds,
      detail,
      createdAt: this.now().toISOString(),
    };
    try {
      await this.store.appendEvent(event);
    } catch (error) {
      // Audit must not take the broker down, but it must be visible.
      this.log.error("failed to record sandbox event", {
        type,
        instanceId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

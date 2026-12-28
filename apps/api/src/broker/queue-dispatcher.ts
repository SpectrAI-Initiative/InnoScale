import type { FastifyBaseLogger } from "fastify";
import { deriveSessionTitle, isDefaultSessionName } from "@/lib/agent/session-title";
import type { SandboxPlacement } from "../deps";
import { keepsOpenCodeSessionIds, type BindingPluginOptions } from "../binding/plugin";
import type { SessionLauncher } from "../binding/session-launcher";
import type { GatewayTurnRunner } from "../gateway/turn-runner";
import type { RuntimeSessionStore } from "../runtime-sessions";
import type { QueueAheadContext, SandboxBroker } from "./broker";
import {
  SandboxError,
  SandboxCapacityError,
  SandboxCircuitOpenError,
  SandboxNotFoundError,
  SandboxQuotaExceededError,
} from "./errors";
import type { QueueOutcome, SandboxQueueRecord, SandboxQueueStore } from "./queue-store";
import type { SandboxStore } from "./store";
import { ACTIVE_STATUSES, type SandboxRecord } from "./types";

const DEFAULT_DISPATCH_POLL_MS = 2_000;
const DEFAULT_MAX_QUEUE_AGE_MS = 2 * 60 * 60 * 1_000;
const DEFAULT_MAX_ATTEMPTS = 5;

export interface QueueDispatcherLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const defaultLogger: QueueDispatcherLogger = {
  info: (obj, msg) => console.info(`[sandbox-queue] ${msg ?? ""}`, obj),
  warn: (obj, msg) => console.warn(`[sandbox-queue] ${msg ?? ""}`, obj),
  error: (obj, msg) => console.error(`[sandbox-queue] ${msg ?? ""}`, obj),
};

export interface SandboxQueueDispatcherDeps {
  broker: SandboxBroker;
  sandboxStore: Pick<SandboxStore, "remoteSlotCounts" | "list" | "listByUser" | "tryGlobalLock">;
  queueStore: SandboxQueueStore;
  runtimeSessions: RuntimeSessionStore;
  sessionLauncher: SessionLauncher;
  turnRunner: GatewayTurnRunner;
  runtimePin: string;
  sandboxDirectory?: string;
  runtimeEnv?: Record<string, string>;
  createTimeoutSec: number;
  pollMs?: number;
  queueMaxAgeMs?: number;
  maxAttempts?: number;
  now?: () => Date;
  log?: FastifyBaseLogger | QueueDispatcherLogger;
  checkEligibility?: (input: {
    userId: string;
    workspaceId: string;
    productSessionId: string;
  }) => Promise<{ status: number; body: Record<string, unknown> } | null>;
  productSessionExists: BindingPluginOptions["productSessionExists"];
  getSessionName?: (input: {
    ownerUserId: string;
    workspaceId: string;
    productSessionId: string;
  }) => Promise<string | null>;
  renameSession?: (input: {
    ownerUserId: string;
    workspaceId: string;
    productSessionId: string;
    name: string;
  }) => Promise<void>;
  /** Called whenever queue rows change so SSE clients update immediately. */
  onQueueChange?: (userId: string | null, reason: string) => void;
}

interface UserSlotLedger {
  total: number;
  yieldableBound: number;
}

/**
 * Shared cross-user FIFO queue dispatcher with Anti-HOL Blocking and
 * per-user serialization.
 */
export class SandboxQueueDispatcher {
  private readonly deps: SandboxQueueDispatcherDeps;
  private readonly now: () => Date;
  private readonly log: FastifyBaseLogger | QueueDispatcherLogger;
  private readonly pollMs: number;
  private readonly queueMaxAgeMs: number;
  private readonly maxAttempts: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private pendingKick = false;
  private readonly inflightExecutions = new Set<Promise<void>>();

  constructor(deps: SandboxQueueDispatcherDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? defaultLogger;
    this.pollMs = deps.pollMs ?? DEFAULT_DISPATCH_POLL_MS;
    this.queueMaxAgeMs = deps.queueMaxAgeMs ?? DEFAULT_MAX_QUEUE_AGE_MS;
    this.maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollMs);
    this.timer.unref?.();
    this.kick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  kick(): void {
    if (this.running) {
      this.pendingKick = true;
      return;
    }
    queueMicrotask(() => {
      void this.tick();
    });
  }

  async waitForIdle(): Promise<void> {
    while (this.running || this.inflightExecutions.size > 0) {
      await Promise.allSettled([...this.inflightExecutions]);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /**
   * Anti-line-jumping guard called inside `broker`'s `slot_alloc` lock when a
   * direct `ensure` or `wake` (not `fromQueue`) requests a new slot.
   */
  async checkQueueAhead(ctx: QueueAheadContext): Promise<"user_quota" | "platform_capacity" | null> {
    const activeQueue = await this.deps.queueStore.listActiveAll();
    if (activeQueue.length === 0) return null;

    // 1. Caller cannot jump ahead of their own earlier queued/dispatching session.
    const ownEarlier = activeQueue.some(
      (item) => item.userId === ctx.userId && item.sessionId !== ctx.sessionId,
    );
    if (ownEarlier) return "user_quota";

    // 2. If caller is already self-yielding one of their own idle hosts
    // (net platform slot change = 0), they do not take capacity from other users.
    if (ctx.userActiveCount >= ctx.maxPerUser) {
      return null;
    }

    // 3. Caller needs +1 net platform slot: block only if earlier eligible
    // global queue items already account for every available platform slot.
    const availablePlatformSlots =
      Math.max(0, ctx.maxInstances - ctx.platformActiveCount) + ctx.platformIdleCount;
    let eligibleDemandAhead = 0;
    const userCountCache = new Map<string, number>();

    for (const item of activeQueue) {
      if (item.sessionId === ctx.sessionId || item.status !== "queued") continue;
      let userCount = userCountCache.get(item.userId);
      if (userCount === undefined) {
        userCount = (await this.deps.sandboxStore.listByUser(item.userId, ACTIVE_STATUSES, "account")).length;
        userCountCache.set(item.userId, userCount);
      }
      if (userCount < ctx.maxPerUser) {
        eligibleDemandAhead += 1;
        if (eligibleDemandAhead >= availablePlatformSlots) {
          return "platform_capacity";
        }
      }
    }
    return null;
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.pendingKick = true;
      return;
    }
    this.running = true;
    try {
      await this.deps.sandboxStore.tryGlobalLock("queue_dispatch", async () => {
        await this.dispatchLocked();
      });
    } catch (error) {
      this.log.warn({ err: error }, "queue dispatch tick failed");
    } finally {
      this.running = false;
      if (this.pendingKick) {
        this.pendingKick = false;
        this.kick();
      }
    }
  }

  private async dispatchLocked(): Promise<void> {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    // 1. Host allocation is not proof of prompt delivery. Retry only work that
    // never acquired the submission right, preserving the original FIFO order.
    const staleBeforeIso = new Date(nowMs - (this.deps.createTimeoutSec + 30) * 1_000).toISOString();
    const staleItems = await this.deps.queueStore.listStaleDispatching(staleBeforeIso);
    for (const stale of staleItems) {
      const retry = stale.status === "preparing" && stale.attempts < this.maxAttempts;
      const changed = await this.deps.queueStore.resolveClaim(stale, retry ? { status: "queued" } : {
        status: "failed",
        failureCode: stale.status === "preparing" ? "dispatch_timeout" : "submission_unknown",
        failureDetail: stale.status === "preparing" ? "Queue preparation timed out" : "Cannot confirm prompt delivery",
      }, nowIso);
      if (changed) this.deps.onQueueChange?.(stale.userId, "queue_stale_recovered");
    }

    // 2. Expire abandoned queued entries.
    const expiredBeforeIso = new Date(nowMs - this.queueMaxAgeMs).toISOString();
    const expired = await this.deps.queueStore.expireOldQueued(expiredBeforeIso, nowIso);
    if (expired > 0) {
      this.deps.onQueueChange?.(null, "queue_expired");
    }

    // 3. Build capacity snapshot across active sandboxes + in-flight dispatching rows.
    const activeSandboxes = await this.deps.sandboxStore.list(ACTIVE_STATUSES);
    const activeQueue = await this.deps.queueStore.listActiveAll();
    const queuedItems = activeQueue.filter((item) => item.status === "queued");
    if (queuedItems.length === 0) return;

    const capacity = await this.deps.broker.platformCapacity();
    const maxPerUser = this.deps.broker.quotaLimit;
    const maxInstances = capacity.limit;

    const liveSessionSet = new Set(activeSandboxes.map((r) => r.sessionId));
    const dispatchingUsers = new Set<string>();
    const ledgerByUser = new Map<string, UserSlotLedger>();
    const ledgerFor = (userId: string): UserSlotLedger => {
      let entry = ledgerByUser.get(userId);
      if (!entry) {
        entry = { total: 0, yieldableBound: 0 };
        ledgerByUser.set(userId, entry);
      }
      return entry;
    };

    const yieldablePool: SandboxRecord[] = [];
    for (const sbx of activeSandboxes) {
      const entry = ledgerFor(sbx.userId);
      entry.total += 1;
      if (sbx.status === "bound") {
        entry.yieldableBound += 1;
        yieldablePool.push(sbx);
      }
    }
    // Foreign slots affect only personal capacity, never local platform capacity or eviction.
    const users = [...new Set(queuedItems.map((item) => item.userId))];
    const remoteCounts = await this.deps.sandboxStore.remoteSlotCounts(users);
    for (const [userId, count] of remoteCounts) ledgerFor(userId).total += count;
    yieldablePool.sort((a, b) => Date.parse(a.lastActiveAt) - Date.parse(b.lastActiveAt));

    let virtualPlatformActive = activeSandboxes.length;
    for (const item of activeQueue) {
      if (item.status === "queued") continue;
      dispatchingUsers.add(item.userId);
      if (!liveSessionSet.has(item.sessionId)) {
        // Reserve virtual capacity for a dispatching item that hasn't created its sandbox row yet.
        const entry = ledgerFor(item.userId);
        if (entry.total < maxPerUser) {
          entry.total += 1;
          virtualPlatformActive += 1;
        } else if (entry.yieldableBound > 0) {
          entry.yieldableBound -= 1;
          const idx = yieldablePool.findIndex((r) => r.userId === item.userId);
          if (idx >= 0) yieldablePool.splice(idx, 1);
        }
      }
    }

    // 4. Scan strictly by seq ASC with Anti-HOL Blocking.
    const claimed: SandboxQueueRecord[] = [];
    for (const item of queuedItems) {
      if (dispatchingUsers.has(item.userId)) continue;

      const userLedger = ledgerFor(item.userId);
      let allocated = false;

      if (liveSessionSet.has(item.sessionId)) {
        // A recovered job can reuse its own idle host without a second slot.
        // Never dispatch over a running turn or take a host reserved above.
        const existing = yieldablePool.findIndex(r => r.sessionId === item.sessionId && r.userId === item.userId);
        if (existing < 0) continue;
        yieldablePool.splice(existing, 1);
        userLedger.yieldableBound -= 1;
        allocated = true;
      } else if (userLedger.total >= maxPerUser) {
        // Personal cap full: allowed only via own idle host self-yield (net 0 platform change).
        if (userLedger.total === maxPerUser && userLedger.yieldableBound > 0) {
          const ownIdx = yieldablePool.findIndex((r) => r.userId === item.userId && r.sessionId !== item.sessionId);
          if (ownIdx >= 0) {
            yieldablePool.splice(ownIdx, 1);
            userLedger.yieldableBound -= 1;
            allocated = true;
          }
        }
      } else {
        // Personal cap has room: needs either a free platform slot or a platform idle yield.
        if (virtualPlatformActive < maxInstances) {
          userLedger.total += 1;
          virtualPlatformActive += 1;
          allocated = true;
        } else if (yieldablePool.length > 0) {
          const victimIdx = yieldablePool.findIndex((r) => r.sessionId !== item.sessionId);
          if (victimIdx >= 0) {
            const [victim] = yieldablePool.splice(victimIdx, 1);
            const victimLedger = ledgerFor(victim.userId);
            victimLedger.total = Math.max(0, victimLedger.total - 1);
            victimLedger.yieldableBound = Math.max(0, victimLedger.yieldableBound - 1);
            userLedger.total += 1;
            allocated = true;
          }
        }
      }

      if (!allocated) continue;

      const next = await this.deps.queueStore.claim(item.id, nowIso);
      if (!next) continue;
      dispatchingUsers.add(item.userId);
      claimed.push(next);
      this.deps.onQueueChange?.(item.userId, "queue_claimed");
    }

    for (const next of claimed) {
      const work = this.executeItem(next).finally(() => {
        this.inflightExecutions.delete(work);
      });
      this.inflightExecutions.add(work);
    }
  }

  private async executeItem(item: SandboxQueueRecord): Promise<void> {
    const nowIso = () => this.now().toISOString();
    let claim = item;
    const finish = async (outcome: QueueOutcome, reason: string) => {
      if (await this.deps.queueStore.resolveClaim(claim, outcome, nowIso())) {
        this.deps.onQueueChange?.(item.userId, reason);
      }
    };
    try {
      const stillClaimed = async () => {
        const current = await this.deps.queueStore.findActiveBySession(item.sessionId);
        return current?.id === item.id && current.status === "preparing" && current.attempts === item.attempts;
      };
      if (!await stillClaimed()) return;

      // 1. Re-check Billing eligibility (402).
      if (this.deps.checkEligibility) {
        const refusal = await this.deps.checkEligibility({
          userId: item.userId,
          workspaceId: item.workspaceId,
          productSessionId: item.sessionId,
        });
        if (refusal) {
          await finish({
            status: "failed", failureCode: "billing_rejected",
            failureDetail: typeof refusal.body.error === "string" ? refusal.body.error : "Billing rejected",
          }, "queue_billing_rejected");
          this.kick();
          return;
        }
      }

      // 2. Re-check session still exists in Agent History (COS).
      const exists = await this.deps.productSessionExists({
        ownerUserId: item.ownerUserId,
        workspaceId: item.workspaceId,
        productSessionId: item.sessionId,
      });
      if (!exists) {
        await finish({ status: "cancelled" }, "queue_session_missing");
        this.kick();
        return;
      }

      // 3. Acquire or resume sandbox (fromQueue bypasses anti-line-jumping check).
      if (!await stillClaimed()) return;
      let ensured: Awaited<ReturnType<SandboxBroker["ensure"]>>;
      try {
        ensured = await this.deps.broker.ensure({
          userId: item.userId,
          workspaceId: item.workspaceId,
          sessionId: item.sessionId,
          workspacePath: item.directory,
          runtimeEnv: this.deps.runtimeEnv,
          fromQueue: true,
        });
      } catch (error) {
        if (
          error instanceof SandboxQuotaExceededError ||
          error instanceof SandboxCapacityError ||
          error instanceof SandboxCircuitOpenError
        ) {
          // Concurrent demand changed slot counts; preserve seq and retry on next wake.
          await finish({ status: "queued" }, "queue_requeued");
          return;
        }
        if (error instanceof SandboxNotFoundError) {
          // Cancelled / session closed mid-create.
          await finish({ status: "cancelled" }, "queue_cancelled");
          this.kick();
          return;
        }
        throw error;
      }

      // A cancellation can land while the provider is provisioning or the
      // gateway is waiting for readiness. Return only this new, idle lease.
      // Never force a shutdown, touch a reused host or evict a newer request.
      const pauseCancelledHost = async () => {
        if (ensured.reused || ensured.runtimeStatus !== "fresh") return;
        const row = await this.deps.queueStore.getById(item.id);
        if (row?.status !== "cancelled" || row.attempts !== item.attempts) return;
        if (await this.deps.queueStore.findActiveBySession(item.sessionId)) return;
        try {
          await this.deps.broker.pause({
            sandboxId: ensured.sandboxId, userId: item.userId, reason: "quota_yield",
          });
        } catch (error) {
          // A concurrent start wins the broker's bound -> pausing check.
          this.log.warn({ err: error, queueId: item.id }, "cancelled queue host could not be paused");
        }
      };
      if (!await stillClaimed()) return await pauseCancelledHost();
      const placement: SandboxPlacement = {
        sandboxId: ensured.sandboxId,
        runtimePin: ensured.runtimePin ?? this.deps.runtimePin,
        directory: this.deps.sandboxDirectory,
        runtimeStatus: ensured.runtimeStatus,
        checkpointId: ensured.checkpointId,
        restoreNotes: ensured.restoreNotes,
      };

      const previous = await this.deps.runtimeSessions.findByProductSessionId(item.sessionId);
      const previousSandboxId = previous?.sandboxId ?? null;
      let binding = await this.deps.runtimeSessions.bind(
        {
          productSessionId: item.sessionId,
          workspaceId: item.workspaceId,
          ownerUserId: item.ownerUserId,
          runtime: "opencode",
          directory: placement.directory ?? item.directory,
          sandboxId: placement.sandboxId,
          runtimePin: placement.runtimePin,
        },
        { keepSessionIds: keepsOpenCodeSessionIds(placement) },
      );

      if (
        previousSandboxId &&
        previousSandboxId !== placement.sandboxId &&
        !keepsOpenCodeSessionIds(placement) &&
        binding.opencodeSessionIds.length > 0
      ) {
        binding = await this.deps.runtimeSessions.updateSessionIds(binding.id, () => []);
      }

      const launched = await this.deps.sessionLauncher.ensureOpenCodeSession(binding, this.log);
      binding = launched.session;
      const opencodeSessionId = binding.opencodeSessionIds[0];

      // 4. Dispatch initial prompt via shared Gateway turn runner (marks host busy BEFORE prompt & settles billing).
      const promptText = item.prompt?.trim();
      if (promptText && !opencodeSessionId) throw new Error("Missing OpenCode session for queued prompt");
      if (promptText && opencodeSessionId) {
        let submitted = false;
        await this.deps.turnRunner.dispatchInternalPrompt({
          beforeSubmit: async () => {
            submitted = await this.deps.queueStore.beginSubmission(item.id, item.attempts, nowIso());
            if (submitted) claim = { ...item, status: "submitting" };
            return submitted;
          },
          binding,
          opencodeSessionId,
          // Reuse the queue record's UUID for the lifetime of this delivery.
          messageId: item.id.replace(/^sbq_/, "msg_"),
          prompt: promptText,
          userId: item.userId,
          log: this.log,
        });
        if (!submitted) return await pauseCancelledHost();
        await this.autoTitleBestEffort(item, promptText);
      }

      await finish({ status: "done" }, "queue_done");
      this.kick();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.error({ err: error, queueId: item.id, sessionId: item.sessionId }, "queued item execution failed");
      await finish({
        status: "failed",
        failureCode: error instanceof SandboxError && error.code === "submission_unknown" ? error.code : "dispatch_failed",
        failureDetail: message.slice(0, 500),
      }, "queue_failed");
      this.kick();
    }
  }

  private async autoTitleBestEffort(item: SandboxQueueRecord, promptText: string): Promise<void> {
    if (!this.deps.getSessionName || !this.deps.renameSession) return;
    try {
      const currentName = await this.deps.getSessionName({
        ownerUserId: item.ownerUserId,
        workspaceId: item.workspaceId,
        productSessionId: item.sessionId,
      });
      if (!currentName || !isDefaultSessionName(currentName)) return;
      const next = deriveSessionTitle(promptText);
      if (!next || next === currentName) return;
      await this.deps.renameSession({
        ownerUserId: item.ownerUserId,
        workspaceId: item.workspaceId,
        productSessionId: item.sessionId,
        name: next,
      });
    } catch (error) {
      this.log.warn({ err: error, sessionId: item.sessionId }, "offline queue auto-title failed");
    }
  }
}

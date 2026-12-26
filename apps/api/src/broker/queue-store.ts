import crypto from "node:crypto";
import { readControlPlaneEnv } from "../../../../src/lib/control-plane-env";
import { SandboxError, SandboxOwnershipError } from "./errors";

export type SandboxQueueReason = "user_quota" | "platform_capacity";
export type SandboxQueueStatus = "queued" | "dispatching" | "submitting" | "done" | "cancelled" | "failed";

export const ACTIVE_QUEUE_STATUSES: readonly SandboxQueueStatus[] = ["queued", "dispatching", "submitting"];
export const DEFAULT_MAX_QUEUE_PER_USER = 10;

export interface SandboxQueueRecord {
  seq: number;
  id: string;
  controlPlane: string;
  userId: string;
  ownerUserId: string;
  workspaceId: string;
  sessionId: string;
  directory: string;
  prompt: string | null;
  reason: SandboxQueueReason;
  status: SandboxQueueStatus;
  activeSessionKey: string | null;
  attempts: number;
  failureCode: string | null;
  failureDetail: string | null;
  dispatchedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueQueueInput {
  userId: string;
  ownerUserId: string;
  workspaceId: string;
  sessionId: string;
  directory: string;
  prompt?: string | null;
  reason: SandboxQueueReason;
  maxPerUserQueue?: number;
  nowIso?: string;
}

export interface EnqueueQueueResult {
  record: SandboxQueueRecord;
  created: boolean;
}

export function activeQueueSessionKey(controlPlane: string, sessionId: string): string {
  return `${controlPlane}:${sessionId}`;
}

export function mergeQueuedPrompt(existing: string | null | undefined, incoming: string, mode: "append" | "replace" = "append"): string {
  const next = incoming.trim();
  if (!next) return existing ?? "";
  if (mode === "replace") return next;
  const current = existing?.trim() ?? "";
  if (!current) return next;
  if (current === next) return current;
  return `${current}\n${next}`;
}

/**
 * Persistence for the unified cross-user FIFO sandbox wait queue.
 */
export interface SandboxQueueStore {
  readonly controlPlane: string;
  getById(id: string): Promise<SandboxQueueRecord | null>;
  findActiveBySession(sessionId: string): Promise<SandboxQueueRecord | null>;
  listActiveForUser(userId: string): Promise<SandboxQueueRecord[]>;
  listActiveAll(): Promise<SandboxQueueRecord[]>;
  enqueue(input: EnqueueQueueInput): Promise<EnqueueQueueResult>;
  updatePrompt(
    userId: string,
    sessionId: string,
    prompt: string,
    mode?: "append" | "replace",
    nowIso?: string,
  ): Promise<SandboxQueueRecord>;
  cancel(userId: string, sessionId: string, nowIso?: string, queueId?: string): Promise<SandboxQueueRecord | null>;
  cancelBySession(sessionId: string, nowIso?: string): Promise<boolean>;
  cancelAllForUser(userId: string, nowIso?: string): Promise<number>;
  beginSubmission(id: string, attempt: number, nowIso: string): Promise<boolean>;
  claim(id: string, nowIso?: string): Promise<SandboxQueueRecord | null>;
  requeue(id: string, nowIso?: string): Promise<SandboxQueueRecord | null>;
  markDone(id: string, nowIso?: string): Promise<void>;
  markFailed(id: string, failureCode: string, failureDetail?: string | null, nowIso?: string): Promise<void>;
  listStaleDispatching(staleBeforeIso: string): Promise<SandboxQueueRecord[]>;
  expireOldQueued(expiredBeforeIso: string, nowIso?: string): Promise<number>;
}

/** In-memory queue store for unit tests and fake control-plane runs. */
export class MemorySandboxQueueStore implements SandboxQueueStore {
  readonly controlPlane: string;
  readonly rows = new Map<string, SandboxQueueRecord>();
  private nextSeq = 1;

  constructor(controlPlane: string = readControlPlaneEnv()) {
    this.controlPlane = controlPlane;
  }

  private sortActive(items: SandboxQueueRecord[]): SandboxQueueRecord[] {
    return items.sort((a, b) => a.seq - b.seq).map((item) => ({ ...item }));
  }

  async getById(id: string): Promise<SandboxQueueRecord | null> {
    const row = this.rows.get(id);
    return row?.controlPlane === this.controlPlane ? { ...row } : null;
  }

  async findActiveBySession(sessionId: string): Promise<SandboxQueueRecord | null> {
    const key = activeQueueSessionKey(this.controlPlane, sessionId);
    for (const row of this.rows.values()) {
      if (row.controlPlane === this.controlPlane && row.activeSessionKey === key && ACTIVE_QUEUE_STATUSES.includes(row.status)) {
        return { ...row };
      }
    }
    return null;
  }

  async listActiveForUser(userId: string): Promise<SandboxQueueRecord[]> {
    const matches: SandboxQueueRecord[] = [];
    for (const row of this.rows.values()) {
      if (row.controlPlane === this.controlPlane && row.userId === userId && ACTIVE_QUEUE_STATUSES.includes(row.status)) {
        matches.push(row);
      }
    }
    return this.sortActive(matches);
  }

  async listActiveAll(): Promise<SandboxQueueRecord[]> {
    const matches: SandboxQueueRecord[] = [];
    for (const row of this.rows.values()) {
      if (row.controlPlane === this.controlPlane && ACTIVE_QUEUE_STATUSES.includes(row.status)) {
        matches.push(row);
      }
    }
    return this.sortActive(matches);
  }

  async enqueue(input: EnqueueQueueInput): Promise<EnqueueQueueResult> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const existing = await this.findActiveBySession(input.sessionId);
    if (existing) {
      if (existing.userId !== input.userId) throw new SandboxOwnershipError();
      const row = this.rows.get(existing.id)!;
      if (row.status === "queued") {
        const trimmed = input.prompt?.trim() ?? "";
        if (trimmed) {
          row.prompt = mergeQueuedPrompt(row.prompt, trimmed, "append");
          row.updatedAt = nowIso;
        }
      }
      return { record: { ...row }, created: false };
    }

    const userActive = await this.listActiveForUser(input.userId);
    const maxQueue = input.maxPerUserQueue ?? DEFAULT_MAX_QUEUE_PER_USER;
    if (userActive.length >= maxQueue) {
      throw new SandboxError(`At most ${maxQueue} queued conversations are allowed`, "queue_full", 429);
    }

    const record: SandboxQueueRecord = {
      seq: this.nextSeq++,
      id: `sbq_${crypto.randomUUID().replace(/-/g, "")}`,
      controlPlane: this.controlPlane,
      userId: input.userId,
      ownerUserId: input.ownerUserId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      directory: input.directory,
      prompt: input.prompt?.trim() ? input.prompt.trim() : null,
      reason: input.reason,
      status: "queued",
      activeSessionKey: activeQueueSessionKey(this.controlPlane, input.sessionId),
      attempts: 0,
      failureCode: null,
      failureDetail: null,
      dispatchedAt: null,
      finishedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.rows.set(record.id, record);
    return { record: { ...record }, created: true };
  }

  async updatePrompt(
    userId: string,
    sessionId: string,
    prompt: string,
    mode: "append" | "replace" = "append",
    nowIso = new Date().toISOString(),
  ): Promise<SandboxQueueRecord> {
    const existing = await this.findActiveBySession(sessionId);
    if (!existing || existing.userId !== userId) {
      throw new SandboxError("Queued session not found", "queue_not_found", 404);
    }
    if (existing.status !== "queued") {
      throw new SandboxError("Conversation is already starting", "queue_dispatching", 409);
    }
    const row = this.rows.get(existing.id)!;
    const trimmed = prompt.trim();
    row.prompt = trimmed ? mergeQueuedPrompt(row.prompt, trimmed, mode) : (mode === "replace" ? null : row.prompt);
    row.updatedAt = nowIso;
    return { ...row };
  }

  async cancel(
    userId: string,
    sessionId: string,
    nowIso = new Date().toISOString(),
    queueId?: string,
  ): Promise<SandboxQueueRecord | null> {
    const existing = await this.findActiveBySession(sessionId);
    if (!existing || existing.userId !== userId) return null;
    if (queueId && queueId !== existing.id) return null;
    if (existing.status === "submitting") {
      throw new SandboxError("Prompt submission has started", "queue_submitting", 409);
    }
    const row = this.rows.get(existing.id)!;
    if (row.status !== "queued" && row.status !== "dispatching") {
      throw new SandboxError("Prompt submission has started", "queue_submitting", 409);
    }
    row.status = "cancelled";
    row.activeSessionKey = null;
    row.finishedAt = nowIso;
    row.updatedAt = nowIso;
    return { ...row };
  }

  async cancelBySession(sessionId: string, nowIso = new Date().toISOString()): Promise<boolean> {
    const existing = await this.findActiveBySession(sessionId);
    if (!existing) return false;
    const row = this.rows.get(existing.id)!;
    row.status = "cancelled";
    row.activeSessionKey = null;
    row.finishedAt = nowIso;
    row.updatedAt = nowIso;
    return true;
  }

  async cancelAllForUser(userId: string, nowIso = new Date().toISOString()): Promise<number> {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.controlPlane === this.controlPlane && row.userId === userId && ACTIVE_QUEUE_STATUSES.includes(row.status)) {
        row.status = "cancelled";
        row.activeSessionKey = null;
        row.finishedAt = nowIso;
        row.updatedAt = nowIso;
        count += 1;
      }
    }
    return count;
  }

  async beginSubmission(id: string, attempt: number, nowIso: string): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.controlPlane !== this.controlPlane || row.status !== "dispatching" || row.attempts !== attempt) return false;
    row.status = "submitting";
    row.dispatchedAt = row.updatedAt = nowIso;
    return true;
  }

  async claim(id: string, nowIso = new Date().toISOString()): Promise<SandboxQueueRecord | null> {
    const row = this.rows.get(id);
    if (!row || row.controlPlane !== this.controlPlane || row.status !== "queued") return null;
    row.status = "dispatching";
    row.attempts += 1;
    row.dispatchedAt = nowIso;
    row.updatedAt = nowIso;
    return { ...row };
  }

  async requeue(id: string, nowIso = new Date().toISOString()): Promise<SandboxQueueRecord | null> {
    const row = this.rows.get(id);
    if (!row || row.controlPlane !== this.controlPlane || row.status !== "dispatching") return null;
    row.status = "queued";
    row.updatedAt = nowIso;
    return { ...row };
  }

  async markDone(id: string, nowIso = new Date().toISOString()): Promise<void> {
    const row = this.rows.get(id);
    if (!row || row.controlPlane !== this.controlPlane || !ACTIVE_QUEUE_STATUSES.includes(row.status)) return;
    row.status = "done";
    row.activeSessionKey = null;
    row.finishedAt = nowIso;
    row.updatedAt = nowIso;
  }

  async markFailed(
    id: string,
    failureCode: string,
    failureDetail: string | null = null,
    nowIso = new Date().toISOString(),
  ): Promise<void> {
    const row = this.rows.get(id);
    if (!row || row.controlPlane !== this.controlPlane || !ACTIVE_QUEUE_STATUSES.includes(row.status)) return;
    row.status = "failed";
    row.failureCode = failureCode;
    row.failureDetail = failureDetail;
    row.activeSessionKey = null;
    row.finishedAt = nowIso;
    row.updatedAt = nowIso;
  }

  async listStaleDispatching(staleBeforeIso: string): Promise<SandboxQueueRecord[]> {
    const cutoff = Date.parse(staleBeforeIso);
    const out: SandboxQueueRecord[] = [];
    for (const row of this.rows.values()) {
      if (row.controlPlane !== this.controlPlane || !(row.status === "dispatching" || row.status === "submitting")) continue;
      const ts = Date.parse(row.dispatchedAt ?? row.updatedAt);
      if (Number.isFinite(ts) && ts < cutoff) out.push(row);
    }
    return this.sortActive(out);
  }

  async expireOldQueued(expiredBeforeIso: string, nowIso = new Date().toISOString()): Promise<number> {
    const cutoff = Date.parse(expiredBeforeIso);
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.controlPlane !== this.controlPlane || row.status !== "queued") continue;
      const ts = Date.parse(row.createdAt);
      if (Number.isFinite(ts) && ts < cutoff) {
        row.status = "failed";
        row.failureCode = "queue_expired";
        row.failureDetail = "Queued wait exceeded retention window";
        row.activeSessionKey = null;
        row.finishedAt = nowIso;
        row.updatedAt = nowIso;
        count += 1;
      }
    }
    return count;
  }
}

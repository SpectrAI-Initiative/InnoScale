import crypto from "node:crypto";
import { and, asc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { readControlPlaneEnv } from "../../../../src/lib/control-plane-env";
import { sandboxQueue } from "../../../../src/lib/db/schema";
import { SandboxError, SandboxOwnershipError } from "./errors";
import {
  ACTIVE_QUEUE_STATUSES,
  DEFAULT_MAX_QUEUE_PER_USER,
  activeQueueSessionKey,
  mergeQueuedPrompt,
  type EnqueueQueueInput,
  type EnqueueQueueResult,
  type SandboxQueueReason,
  type SandboxQueueRecord,
  type SandboxQueueStatus,
  type SandboxQueueStore,
} from "./queue-store";

const schema = { sandboxQueue };
type Row = typeof sandboxQueue.$inferSelect;

function toRecord(row: Row): SandboxQueueRecord {
  return {
    seq: Number(row.seq),
    id: row.id,
    controlPlane: row.controlPlane,
    userId: row.userId,
    ownerUserId: row.ownerUserId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    directory: row.directory,
    prompt: row.prompt ?? null,
    reason: row.reason as SandboxQueueReason,
    status: row.status as SandboxQueueStatus,
    activeSessionKey: row.activeSessionKey ?? null,
    attempts: Number(row.attempts ?? 0),
    failureCode: row.failureCode ?? null,
    failureDetail: row.failureDetail ?? null,
    dispatchedAt: row.dispatchedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  const errno = (error as { errno?: unknown }).errno;
  return code === "ER_DUP_ENTRY" || errno === 1062;
}

/** MySQL-backed authoritative queue shared across all control-plane instances. */
export class MysqlSandboxQueueStore implements SandboxQueueStore {
  readonly controlPlane: string;
  private readonly db: MySql2Database<typeof schema>;

  constructor(pool: Pool, controlPlane: string = readControlPlaneEnv()) {
    this.controlPlane = controlPlane;
    this.db = drizzle(pool, { schema, mode: "default" });
  }

  async findActiveBySession(sessionId: string): Promise<SandboxQueueRecord | null> {
    const key = activeQueueSessionKey(this.controlPlane, sessionId);
    const rows = await this.db
      .select()
      .from(sandboxQueue)
      .where(and(eq(sandboxQueue.controlPlane, this.controlPlane), eq(sandboxQueue.activeSessionKey, key)))
      .limit(1);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async listActiveForUser(userId: string): Promise<SandboxQueueRecord[]> {
    const rows = await this.db
      .select()
      .from(sandboxQueue)
      .where(
        and(
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.userId, userId),
          inArray(sandboxQueue.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      )
      .orderBy(asc(sandboxQueue.seq));
    return rows.map(toRecord);
  }

  async listActiveAll(): Promise<SandboxQueueRecord[]> {
    const rows = await this.db
      .select()
      .from(sandboxQueue)
      .where(
        and(
          eq(sandboxQueue.controlPlane, this.controlPlane),
          inArray(sandboxQueue.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      )
      .orderBy(asc(sandboxQueue.seq));
    return rows.map(toRecord);
  }

  async enqueue(input: EnqueueQueueInput): Promise<EnqueueQueueResult> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const existing = await this.findActiveBySession(input.sessionId);
    if (existing) {
      return this.reuseExisting(existing, input, nowIso);
    }

    const activeCount = await this.countActiveForUser(input.userId);
    const maxQueue = input.maxPerUserQueue ?? DEFAULT_MAX_QUEUE_PER_USER;
    if (activeCount >= maxQueue) {
      throw new SandboxError(`At most ${maxQueue} queued conversations are allowed`, "queue_full", 429);
    }

    const id = `sbq_${crypto.randomUUID().replace(/-/g, "")}`;
    const key = activeQueueSessionKey(this.controlPlane, input.sessionId);
    const prompt = input.prompt?.trim() ? input.prompt.trim() : null;
    try {
      await this.db.insert(sandboxQueue).values({
        id,
        controlPlane: this.controlPlane,
        userId: input.userId,
        ownerUserId: input.ownerUserId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        directory: input.directory,
        prompt,
        reason: input.reason,
        status: "queued",
        activeSessionKey: key,
        attempts: 0,
        failureCode: null,
        failureDetail: null,
        dispatchedAt: null,
        finishedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const inserted = await this.getById(id);
      if (!inserted) throw new Error("Failed to read back inserted sandbox queue item");
      return { record: inserted, created: true };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const raced = await this.findActiveBySession(input.sessionId);
        if (raced) return this.reuseExisting(raced, input, nowIso);
      }
      throw error;
    }
  }

  private async reuseExisting(
    existing: SandboxQueueRecord,
    input: EnqueueQueueInput,
    nowIso: string,
  ): Promise<EnqueueQueueResult> {
    if (existing.userId !== input.userId) throw new SandboxOwnershipError();
    const trimmed = input.prompt?.trim() ?? "";
    if (existing.status === "queued" && trimmed) {
      const merged = mergeQueuedPrompt(existing.prompt, trimmed, "append");
      if (merged !== (existing.prompt ?? "")) {
        await this.db
          .update(sandboxQueue)
          .set({ prompt: merged, updatedAt: nowIso })
          .where(
            and(
              eq(sandboxQueue.id, existing.id),
              eq(sandboxQueue.controlPlane, this.controlPlane),
              eq(sandboxQueue.status, "queued"),
            ),
          );
      }
    }
    const fresh = (await this.getById(existing.id)) ?? existing;
    return { record: fresh, created: false };
  }

  private async countActiveForUser(userId: string): Promise<number> {
    const rows = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(sandboxQueue)
      .where(
        and(
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.userId, userId),
          inArray(sandboxQueue.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      );
    return Number(rows[0]?.n ?? 0);
  }

  private async getById(id: string): Promise<SandboxQueueRecord | null> {
    const rows = await this.db
      .select()
      .from(sandboxQueue)
      .where(and(eq(sandboxQueue.id, id), eq(sandboxQueue.controlPlane, this.controlPlane)))
      .limit(1);
    return rows[0] ? toRecord(rows[0]) : null;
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
    const trimmed = prompt.trim();
    const nextPrompt = trimmed ? mergeQueuedPrompt(existing.prompt, trimmed, mode) : (mode === "replace" ? null : existing.prompt);
    const [result] = await this.db
      .update(sandboxQueue)
      .set({ prompt: nextPrompt, updatedAt: nowIso })
      .where(
        and(
          eq(sandboxQueue.id, existing.id),
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.status, "queued"),
        ),
      );
    if (result.affectedRows === 0) {
      throw new SandboxError("Conversation is already starting", "queue_dispatching", 409);
    }
    const updated = await this.getById(existing.id);
    if (!updated) throw new SandboxError("Queued session not found", "queue_not_found", 404);
    return updated;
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
    const [result] = await this.db
      .update(sandboxQueue)
      .set({
        status: "cancelled",
        activeSessionKey: null,
        finishedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.id, existing.id),
          eq(sandboxQueue.controlPlane, this.controlPlane),
          inArray(sandboxQueue.status, ["queued", "dispatching"]),
        ),
      );
    if (result.affectedRows === 0) {
      throw new SandboxError("Prompt submission has started", "queue_submitting", 409);
    }
    return (await this.getById(existing.id)) ?? { ...existing, status: "cancelled", activeSessionKey: null, finishedAt: nowIso, updatedAt: nowIso };
  }

  async cancelBySession(sessionId: string, nowIso = new Date().toISOString()): Promise<boolean> {
    const key = activeQueueSessionKey(this.controlPlane, sessionId);
    const [result] = await this.db
      .update(sandboxQueue)
      .set({
        status: "cancelled",
        activeSessionKey: null,
        finishedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.activeSessionKey, key),
          isNotNull(sandboxQueue.activeSessionKey),
        ),
      );
    return result.affectedRows > 0;
  }

  async cancelAllForUser(userId: string, nowIso = new Date().toISOString()): Promise<number> {
    const [result] = await this.db
      .update(sandboxQueue)
      .set({
        status: "cancelled",
        activeSessionKey: null,
        finishedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.userId, userId),
          inArray(sandboxQueue.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      );
    return Number(result.affectedRows ?? 0);
  }

  // The same row is the serialization point for DELETE and the gateway.
  // An expired worker must not consume a new attempt of the same queue item.
  async beginSubmission(id: string, attempt: number, nowIso: string): Promise<boolean> {
    const [result] = await this.db.update(sandboxQueue)
      .set({ status: "submitting", dispatchedAt: nowIso, updatedAt: nowIso })
      .where(and(
        eq(sandboxQueue.controlPlane, this.controlPlane),
        eq(sandboxQueue.id, id),
        eq(sandboxQueue.attempts, attempt),
        eq(sandboxQueue.status, "dispatching"),
      ));
    return result.affectedRows === 1;
  }

  async claim(id: string, nowIso = new Date().toISOString()): Promise<SandboxQueueRecord | null> {
    const [result] = await this.db
      .update(sandboxQueue)
      .set({
        status: "dispatching",
        attempts: sql`${sandboxQueue.attempts} + 1`,
        dispatchedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.id, id),
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.status, "queued"),
        ),
      );
    if (result.affectedRows === 0) return null;
    return this.getById(id);
  }

  async requeue(id: string, nowIso = new Date().toISOString()): Promise<SandboxQueueRecord | null> {
    const [result] = await this.db
      .update(sandboxQueue)
      .set({
        status: "queued",
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.id, id),
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.status, "dispatching"),
        ),
      );
    if (result.affectedRows === 0) return null;
    return this.getById(id);
  }

  async markDone(id: string, nowIso = new Date().toISOString()): Promise<void> {
    await this.db
      .update(sandboxQueue)
      .set({
        status: "done",
        activeSessionKey: null,
        finishedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.id, id),
          eq(sandboxQueue.controlPlane, this.controlPlane),
          inArray(sandboxQueue.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      );
  }

  async markFailed(
    id: string,
    failureCode: string,
    failureDetail: string | null = null,
    nowIso = new Date().toISOString(),
  ): Promise<void> {
    await this.db
      .update(sandboxQueue)
      .set({
        status: "failed",
        failureCode,
        failureDetail,
        activeSessionKey: null,
        finishedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.id, id),
          eq(sandboxQueue.controlPlane, this.controlPlane),
          inArray(sandboxQueue.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      );
  }

  async listStaleDispatching(staleBeforeIso: string): Promise<SandboxQueueRecord[]> {
    const rows = await this.db
      .select()
      .from(sandboxQueue)
      .where(
        and(
          eq(sandboxQueue.controlPlane, this.controlPlane),
          inArray(sandboxQueue.status, ["dispatching", "submitting"]),
          lt(sql`COALESCE(${sandboxQueue.dispatchedAt}, ${sandboxQueue.updatedAt})`, staleBeforeIso),
        ),
      )
      .orderBy(asc(sandboxQueue.seq));
    return rows.map(toRecord);
  }

  async expireOldQueued(expiredBeforeIso: string, nowIso = new Date().toISOString()): Promise<number> {
    const [result] = await this.db
      .update(sandboxQueue)
      .set({
        status: "failed",
        failureCode: "queue_expired",
        failureDetail: "Queued wait exceeded retention window",
        activeSessionKey: null,
        finishedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(sandboxQueue.controlPlane, this.controlPlane),
          eq(sandboxQueue.status, "queued"),
          lt(sandboxQueue.createdAt, expiredBeforeIso),
        ),
      );
    return Number(result.affectedRows ?? 0);
  }
}

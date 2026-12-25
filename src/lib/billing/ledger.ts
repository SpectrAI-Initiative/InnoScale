import type { BillingTx } from "./access-keys";
import { freeGrantPolicy } from "./config";
import { billingPeriodId, isCreditAmount, normalizeCredits, tokensToCredits, TOKENS_PER_CREDIT } from "./credits";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db as businessDb } from "@/lib/db";
import { billingDb as db, ensureBillingSubject } from "./database";
import { billingAccounts, billingLedger, billingPeriodGrants, billingReservations, users } from "@/lib/db/schema";
import {
  BillingSuspendedError,
  InsufficientCreditsError,
  type AgentBillingAttribution,
} from "@/lib/runtime/billing-contract/types";
import { ensureModelApiKeyForUser } from "./model-api-keys";

export { BillingSuspendedError, InsufficientCreditsError, type AgentBillingAttribution };

/** Serialize all wallet mutations on the account row, including duplicate requests. */
export async function grantCredits(
  userId: string,
  credits: number,
  meta: { idempotencyKey: string; actorUserId: string; reason: string },
) {
  if (!isCreditAmount(credits) || credits <= 0) throw new RangeError("credits must be a positive amount with at most one decimal");
  if (!meta.reason.trim() || !meta.idempotencyKey.trim() || meta.idempotencyKey.length > 191) {
    throw new Error("A reason and idempotency key are required");
  }
  const [target] = await businessDb.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  if (!target) throw new Error("Billing user not found");
  await ensureBillingSubject(userId);
  await ensureBillingSubject(meta.actorUserId);
  return db.transaction(async (tx) => {
    await tx.insert(billingAccounts).values({ userId })
      .onDuplicateKeyUpdate({ set: { userId: sql`${billingAccounts.userId}` } });
    const [account] = await tx.select().from(billingAccounts)
      .where(eq(billingAccounts.userId, userId)).for("update");
    const [existing] = await tx.select().from(billingLedger).where(and(
      eq(billingLedger.userId, userId), eq(billingLedger.idempotencyKey, meta.idempotencyKey),
    ));
    if (existing) {
      if (existing.deltaCredits !== credits || existing.actorUserId !== meta.actorUserId || existing.reason !== meta.reason) {
        throw new Error("Idempotency key already used for a different grant");
      }
      return existing;
    }
    const balanceCredits = normalizeCredits(account.balanceCredits + credits);
    if (!isCreditAmount(balanceCredits)) throw new RangeError("Credit balance overflow");
    const entry = {
      id: nanoid(), userId, idempotencyKey: meta.idempotencyKey,
      kind: "manual_topup", deltaCredits: credits, balanceCredits,
      actorUserId: meta.actorUserId, reason: meta.reason,
    };
    await tx.update(billingAccounts).set({ balanceCredits, updatedAt: new Date().toISOString() })
      .where(eq(billingAccounts.userId, userId));
    await tx.insert(billingLedger).values(entry);
    return entry;
  }).then(async (entry) => {
    await ensureModelApiKeyForUser(userId).catch((error) => {
      console.error("[billing] TokenHub model key ensure failed after grant", error);
    });
    return entry;
  });
}

export async function getUsage(userId: string) {
  const [account] = await db.select().from(billingAccounts).where(eq(billingAccounts.userId, userId));
  const entries = await db.select().from(billingLedger).where(eq(billingLedger.userId, userId))
    .orderBy(sql`${billingLedger.createdAt} desc`, sql`${billingLedger.id} desc`).limit(100);
  return {
    balanceCredits: account?.balanceCredits ?? 0,
    reservedCredits: account?.reservedCredits ?? 0,
    availableCredits: account?.balanceCredits ?? 0,
    suspendedAt: account?.suspendedAt ?? null,
    suspendedReason: account?.suspendedReason ?? null,
    tokensPerCredit: TOKENS_PER_CREDIT, entries,
  };
}

export interface SettledTurn { tokens: number; credits: number; at: string }

/**
 * Historical ledger rows may have been written while a dedicated billing
 * instance still had bigint credit columns: MySQL rounded 3.1 to 3 and 0.1 to 0.
 * Token counts were always exact, so prefer recomputing display credits from
 * tokens. Rows without tokens (manual adjustments) keep their stored amount.
 */
export function settledCreditsForRow(row: { credits: number; tokens: number | null }): number {
  const stored = Math.max(0, Math.round(Number(row.credits ?? 0) * 10) / 10);
  if (row.tokens !== null && row.tokens !== undefined && row.tokens > 0) {
    return tokensToCredits(row.tokens);
  }
  return stored;
}

/**
 * Normalize raw ledger rows (newest first) into clean, one-decimal settled
 * turns plus totals. Kept pure so the authoritative-credit path is testable
 * without a database: each row is one gateway turn, never re-rounded into a
 * different number than the ledger charged.
 */
export function summarizeSettledTurns(rows: Array<{ credits: number; tokens: number | null; at: string | null }>): {
  tokens: number;
  credits: number;
  turns: SettledTurn[];
} {
  const turns = rows.map((row) => ({
    tokens: Math.max(0, Math.floor(Number(row.tokens ?? 0)) || 0),
    credits: Math.max(0, Math.round(Number(row.credits ?? 0) * 10) / 10),
    at: String(row.at ?? ""),
  }));
  return {
    tokens: turns.reduce((sum, turn) => sum + turn.tokens, 0),
    credits: Math.round(turns.reduce((sum, turn) => sum + turn.credits, 0) * 10) / 10,
    turns,
  };
}

/**
 * Authoritative compute already settled for one OpenCode session, as the sum
 * of the gateway's usage ledger rows (`reason = opencode:<sid>`). The chat view
 * uses this instead of estimating credits from message tokens, so the number a
 * user sees on a reply is exactly what the ledger charged — one decimal, no
 * double counting across the agent's intermediate steps.
 */
export async function getSessionSettledUsage(userId: string, opencodeSessionId: string): Promise<{
  tokens: number;
  credits: number;
  turns: Array<{ tokens: number; credits: number; at: string; sessionId?: string }>;
  bySession: Record<string, Array<{ tokens: number; credits: number; at: string }>>;
}> {
  const sid = opencodeSessionId?.trim();
  if (!sid) return { tokens: 0, credits: 0, turns: [], bySession: {} };
  const result = await getSessionsSettledUsage(userId, [sid]);
  return result;
}

/**
 * Authoritative compute already settled across one or more OpenCode sessions
 * belonging to a conversation (e.g. across sandbox release/rebuild), grouped by
 * `opencodeSessionId` so the chat view can align each turn strictly inside the
 * OpenCode session that produced it without ever overwriting earlier sandboxes.
 */
export async function getSessionsSettledUsage(userId: string, opencodeSessionIds: string[]): Promise<{
  tokens: number;
  credits: number;
  turns: Array<{ tokens: number; credits: number; at: string; sessionId: string }>;
  bySession: Record<string, Array<{ tokens: number; credits: number; at: string }>>;
}> {
  const uniqueIds = [...new Set(opencodeSessionIds.map((id) => id.trim()).filter(Boolean))].slice(0, 50);
  if (uniqueIds.length === 0) return { tokens: 0, credits: 0, turns: [], bySession: {} };
  const reasons = uniqueIds.map((id) => `opencode:${id}`);
  // Newest first; each row is one gateway-settled turn with its own delta.
  const rows = await db.select({
    credits: sql<number>`-${billingLedger.deltaCredits}`.mapWith(Number),
    tokens: billingLedger.tokens,
    at: billingLedger.createdAt,
    reason: billingLedger.reason,
  }).from(billingLedger)
    .where(and(eq(billingLedger.userId, userId), inArray(billingLedger.reason, reasons), eq(billingLedger.kind, "usage")))
    .orderBy(sql`${billingLedger.createdAt} desc`, sql`${billingLedger.id} desc`);

  const bySession: Record<string, Array<{ tokens: number; credits: number; at: string }>> = {};
  const turns: Array<{ tokens: number; credits: number; at: string; sessionId: string }> = [];
  for (const row of rows) {
    const rawReason = String(row.reason ?? "");
    const sessionId = rawReason.startsWith("opencode:") ? rawReason.slice("opencode:".length) : rawReason;
    const settled = {
      tokens: Math.max(0, Math.floor(Number(row.tokens ?? 0)) || 0),
      credits: settledCreditsForRow(row),
      at: String(row.at ?? ""),
    };
    turns.push({ ...settled, sessionId });
    if (!bySession[sessionId]) bySession[sessionId] = [];
    bySession[sessionId].push(settled);
  }
  const summary = summarizeSettledTurns(turns);
  return {
    tokens: summary.tokens,
    credits: summary.credits,
    turns,
    bySession,
  };
}

/** The billing accounts an administrator has suspended, newest first. */
export async function listSuspendedAccounts(): Promise<Array<{ userId: string; suspendedAt: string; suspendedReason: string | null }>> {
  const rows = await db.select({
    userId: billingAccounts.userId,
    suspendedAt: billingAccounts.suspendedAt,
    suspendedReason: billingAccounts.suspendedReason,
  }).from(billingAccounts).where(isNotNull(billingAccounts.suspendedAt));
  return rows
    .map((row) => ({ userId: row.userId, suspendedAt: row.suspendedAt as string, suspendedReason: row.suspendedReason ?? null }))
    .sort((a, b) => b.suspendedAt.localeCompare(a.suspendedAt));
}

/** Throws `BillingSuspendedError` (a 402, like an empty balance) while the account is suspended. */
export function assertNotSuspended(usage: { suspendedAt: string | null; suspendedReason: string | null }): void {
  if (usage.suspendedAt) throw new BillingSuspendedError(usage.suspendedAt, usage.suspendedReason);
}

/**
 * Suspends or resumes a billing account. Suspension refuses every new use of
 * credit whatever the balance; it does not touch the balance. Each change is
 * kept in the ledger as a zero-credit entry naming who made it and why.
 * Returns whether anything changed.
 */
export async function setBillingSuspension(
  userId: string,
  input: { suspended: boolean; actorUserId: string; reason: string },
): Promise<{ changed: boolean; suspendedAt: string | null }> {
  const reason = input.reason.trim();
  if (input.suspended && !reason) throw new Error("A reason is required to suspend a billing account");
  if (reason.length > 200) throw new RangeError("The reason is longer than 200 characters");
  const [target] = await businessDb.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  if (!target) throw new Error("Billing user not found");
  await ensureBillingSubject(userId);
  await ensureBillingSubject(input.actorUserId);
  return db.transaction(async (tx) => {
    const account = await lockAccount(tx, userId);
    if (!!account.suspendedAt === input.suspended) return { changed: false, suspendedAt: account.suspendedAt ?? null };
    const now = new Date().toISOString();
    const suspendedAt = input.suspended ? now : null;
    await tx.update(billingAccounts)
      .set({ suspendedAt, suspendedReason: input.suspended ? reason : null, updatedAt: now })
      .where(eq(billingAccounts.userId, userId));
    await tx.insert(billingLedger).values({
      id: nanoid(), userId, idempotencyKey: `${input.suspended ? "suspend" : "resume"}:${nanoid()}`,
      kind: input.suspended ? "account_suspended" : "account_resumed",
      deltaCredits: 0, balanceCredits: account.balanceCredits,
      actorUserId: input.actorUserId, reason: reason || null,
    });
    return { changed: true, suspendedAt };
  });
}

export async function ensurePeriodFreeGrant(userId: string, now = new Date()) {
  const policy = freeGrantPolicy(now);
  if (!policy.active) {
    await ensureModelApiKeyForUser(userId).catch((error) => {
      console.error("[billing] TokenHub model key ensure failed", error);
    });
    return { granted: false };
  }
  await ensureBillingSubject(userId);
  const periodId = billingPeriodId(now);
  const result = await db.transaction(async (tx) => {
    await lockAccount(tx, userId);
    const [existing] = await tx.select().from(billingPeriodGrants).where(and(
      eq(billingPeriodGrants.userId, userId), eq(billingPeriodGrants.periodId, periodId),
      eq(billingPeriodGrants.grantType, "period_free"),
    ));
    if (existing) return { granted: false };
    const [account] = await tx.select().from(billingAccounts).where(eq(billingAccounts.userId, userId));
    const balanceCredits = normalizeCredits(account.balanceCredits + policy.credits);
    if (!isCreditAmount(balanceCredits)) throw new RangeError("Credit balance overflow");
    await tx.update(billingAccounts).set({ balanceCredits, updatedAt: now.toISOString() }).where(eq(billingAccounts.userId, userId));
    await tx.insert(billingPeriodGrants).values({ id: nanoid(), userId, periodId, grantType: "period_free", credits: policy.credits });
    await tx.insert(billingLedger).values({ id: nanoid(), userId, idempotencyKey: `period_free:${periodId}`, kind: "period_free_grant", deltaCredits: policy.credits, balanceCredits });
    return { granted: true };
  });
  // TokenHub CreateApiKey is outside the ledger lock; quota is 200/主账号/地域 by default.
  await ensureModelApiKeyForUser(userId).catch((error) => {
    console.error("[billing] TokenHub model key ensure failed after period grant", error);
  });
  return result;
}

async function lockAccount(tx: BillingTx, userId: string) {
  await tx.insert(billingAccounts).values({ userId }).onDuplicateKeyUpdate({ set: { userId: sql`${billingAccounts.userId}` } });
  const [account] = await tx.select().from(billingAccounts).where(eq(billingAccounts.userId, userId)).for("update");
  return account;
}

/** A durable settlement record with no credit hold. Request handlers enforce admission. */
export async function openUsage(userId: string, id: string, attribution?: AgentBillingAttribution) {
  await ensureBillingSubject(userId);
  await db.insert(billingReservations).values({ id, userId, credits: 0, status: "reserved", ...attribution });
}

/** Commit one completed Agent turn atomically; failed and abandoned turns never enter the ledger. */
export function settleAgentTurn(userId: string, attribution: AgentBillingAttribution, usage: {
  tokens: number;
  credits: number;
}, signal: AbortSignal, source?: string) {
  return settleCompletedUsage(userId, `agent-turn:${attribution.agentRunId}`, usage, signal, source, attribution);
}

export async function settleCompletedUsage(userId: string, id: string, usage: {
  tokens: number;
  credits: number;
}, signal: AbortSignal, source?: string, attribution?: AgentBillingAttribution) {
  const { tokens, credits } = usage;
  if (!Number.isSafeInteger(tokens) || tokens < 0 || !isCreditAmount(credits) || credits < 0) {
    throw new RangeError("Invalid Agent turnover usage");
  }
  signal.throwIfAborted();
  await ensureBillingSubject(userId);
  await db.transaction(async tx => {
    const account = await lockAccount(tx, userId);
    signal.throwIfAborted();
    const [existing] = await tx.select().from(billingReservations).where(eq(billingReservations.id, id));
    if (existing) {
      if (existing.userId !== userId || existing.status !== "committed" || existing.tokens !== tokens
        || existing.agentWorkspaceId !== (attribution?.agentWorkspaceId ?? null) || existing.agentSessionId !== (attribution?.agentSessionId ?? null)) {
        throw new Error("Agent settlement conflict");
      }
      return;
    }
    const balanceCredits = normalizeCredits(account.balanceCredits - credits);
    if (!isCreditAmount(balanceCredits)) throw new RangeError("Credit balance overflow");
    const updatedAt = new Date().toISOString();
    await tx.update(billingAccounts).set({ balanceCredits, updatedAt }).where(eq(billingAccounts.userId, userId));
    await tx.insert(billingReservations).values({ id, userId, credits: 0, status: "committed", tokens, ...attribution });
    await tx.insert(billingLedger).values({
      id: nanoid(), userId, idempotencyKey: `settle:${id}`, kind: "usage", deltaCredits: -credits, balanceCredits, tokens, reason: source,
    });
    signal.throwIfAborted();
  });
}

/** Claim one server-approved continuation, once, without creating a charge. */
export async function consumeAgentContinuation(userId: string, runId: string) {
  await ensureBillingSubject(userId);
  try {
    await db.insert(billingReservations).values({
      id: `continue:${runId}`, userId, credits: 0, status: "refunded",
    });
    return true;
  } catch (error) {
    const details = error instanceof Error && error.cause ? error.cause : error;
    if (details && typeof details === "object" && "code" in details && details.code === "ER_DUP_ENTRY") return false;
    throw error;
  }
}

export async function reserve(userId: string, reservationId: string, credits: number, attribution?: AgentBillingAttribution) {
  if (!isCreditAmount(credits) || credits <= 0) throw new RangeError("Invalid reservation credits");
  if (!reservationId || reservationId.length > 191) throw new RangeError("Invalid reservation id");
  await ensureBillingSubject(userId);
  return db.transaction(async (tx) => {
    const account = await lockAccount(tx, userId);
    const [existing] = await tx.select().from(billingReservations).where(eq(billingReservations.id, reservationId)).for("update");
    if (existing) {
      if (existing.userId !== userId || existing.credits !== credits || existing.status !== "reserved"
        || existing.agentRunId !== (attribution?.agentRunId ?? null)
        || existing.agentWorkspaceId !== (attribution?.agentWorkspaceId ?? null)
        || existing.agentSessionId !== (attribution?.agentSessionId ?? null)) throw new Error("Reservation conflict");
      return existing;
    }
    const available = account.balanceCredits - account.reservedCredits;
    if (available < credits) throw new InsufficientCreditsError(available, credits);
    await tx.update(billingAccounts).set({ reservedCredits: normalizeCredits(account.reservedCredits + credits), updatedAt: new Date().toISOString() }).where(eq(billingAccounts.userId, userId));
    const reservation = { id: reservationId, userId, credits, status: "reserved" as const, ...attribution };
    await tx.insert(billingReservations).values(reservation);
    return reservation;
  });
}

export async function commit(userId: string, reservationId: string, tokens: number, source?: string) {
  const credits = tokensToCredits(tokens);
  return settle(userId, reservationId, credits, tokens, "committed", source ? { reason: source } : undefined);
}
export async function refund(userId: string, reservationId: string) {
  return settle(userId, reservationId, 0, 0, "refunded");
}
/** End the live hold without recording an invented usage or refund. */
export async function releaseUnverifiedReservation(userId: string, reservationId: string) {
  await db.transaction(async tx => {
    const account = await lockAccount(tx, userId);
    const [reservation] = await tx.select().from(billingReservations)
      .where(eq(billingReservations.id, reservationId)).for("update");
    if (!reservation || reservation.userId !== userId) throw new Error("Reservation not found");
    if (reservation.status !== "reserved") return;
    const updatedAt = new Date().toISOString();
    await tx.update(billingAccounts)
      .set({ reservedCredits: normalizeCredits(account.reservedCredits - reservation.credits), updatedAt })
      .where(eq(billingAccounts.userId, userId));
    await tx.update(billingReservations).set({ status: "unverified", updatedAt })
      .where(eq(billingReservations.id, reservationId));
  });
}

async function settle(userId: string, reservationId: string, credits: number, tokens: number, status: "committed" | "refunded", audit?: { actorUserId?: string; reason: string }) {
  return db.transaction(async (tx) => {
    const account = await lockAccount(tx, userId);
    const [reservation] = await tx.select().from(billingReservations).where(eq(billingReservations.id, reservationId)).for("update");
    if (!reservation || reservation.userId !== userId) throw new Error("Reservation not found");
    if (reservation.status !== "reserved" && reservation.status !== "unverified") {
      if (reservation.status !== status || reservation.tokens !== tokens) throw new Error("Reservation settlement conflict");
      return;
    }
    const balanceCredits = normalizeCredits(account.balanceCredits - credits);
    const heldCredits = reservation.status === "reserved" ? reservation.credits : 0;
    const updatedAt = new Date().toISOString();
    await tx.update(billingAccounts).set({ balanceCredits, reservedCredits: account.reservedCredits - heldCredits, updatedAt }).where(eq(billingAccounts.userId, userId));
    await tx.update(billingReservations).set({ status, tokens, updatedAt }).where(eq(billingReservations.id, reservationId));
    await tx.insert(billingLedger).values({ id: nanoid(), userId, idempotencyKey: `settle:${reservationId}`, kind: status === "committed" ? "usage" : "refund", deltaCredits: -credits, balanceCredits, tokens, ...audit });
  });
}

export async function listPendingReservations() {
  return db.select().from(billingReservations).where(inArray(billingReservations.status, ["reserved", "unverified"]))
    .orderBy(billingReservations.createdAt).limit(200);
}

export async function reconcileReservation(input: {
  userId: string; reservationId: string; tokens: number | null; actorUserId: string; reason: string;
}) {
  if (!input.reason.trim()) throw new Error("Reconciliation reason required");
  await ensureBillingSubject(input.actorUserId);
  const credits = input.tokens === null ? 0 : tokensToCredits(input.tokens);
  return settle(input.userId, input.reservationId, credits, input.tokens ?? 0,
    input.tokens === null ? "refunded" : "committed", { actorUserId: input.actorUserId, reason: input.reason });
}

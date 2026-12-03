import { ensureAccessKeyForUser, type BillingTx } from "./access-keys";
import { freeGrantPolicy } from "./config";
import { billingPeriodId, tokensToCredits, TOKENS_PER_CREDIT } from "./credits";
import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { billingAccounts, billingLedger, billingPeriodGrants, billingReservations, users } from "@/lib/db/schema";

export class InsufficientCreditsError extends Error {
  readonly status = 402;
  constructor(available?: number, required?: number) {
    super(available !== undefined && required !== undefined
      ? `Insufficient credits (available=${available}, required=${required})`
      : "Insufficient credits");
  }
}

/** Serialize all wallet mutations on the account row, including duplicate requests. */
export async function grantCredits(
  userId: string,
  credits: number,
  meta: { idempotencyKey: string; actorUserId: string; reason: string },
) {
  if (!Number.isSafeInteger(credits) || credits <= 0) throw new RangeError("credits must be a positive safe integer");
  if (!meta.reason.trim() || !meta.idempotencyKey.trim() || meta.idempotencyKey.length > 191) {
    throw new Error("A reason and idempotency key are required");
  }
  const [target] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  if (!target) throw new Error("Billing user not found");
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
    const balanceCredits = account.balanceCredits + credits;
    if (!Number.isSafeInteger(balanceCredits)) throw new RangeError("Credit balance overflow");
    const entry = {
      id: nanoid(), userId, idempotencyKey: meta.idempotencyKey,
      kind: "manual_topup", deltaCredits: credits, balanceCredits,
      actorUserId: meta.actorUserId, reason: meta.reason,
    };
    await tx.update(billingAccounts).set({ balanceCredits, updatedAt: new Date().toISOString() })
      .where(eq(billingAccounts.userId, userId));
    await tx.insert(billingLedger).values(entry);
    await ensureAccessKeyForUser(tx, userId);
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
    availableCredits: (account?.balanceCredits ?? 0) - (account?.reservedCredits ?? 0),
    tokensPerCredit: TOKENS_PER_CREDIT, entries,
  };
}

export async function ensurePeriodFreeGrant(userId: string, now = new Date()) {
  const policy = freeGrantPolicy(now);
  if (!policy.active) return { granted: false, accessKey: null };
  const periodId = billingPeriodId(now);
  return db.transaction(async (tx) => {
    await lockAccount(tx, userId);
    const [existing] = await tx.select().from(billingPeriodGrants).where(and(
      eq(billingPeriodGrants.userId, userId), eq(billingPeriodGrants.periodId, periodId),
      eq(billingPeriodGrants.grantType, "period_free"),
    ));
    if (existing) return { granted: false, accessKey: await ensureAccessKeyForUser(tx, userId) };
    const [account] = await tx.select().from(billingAccounts).where(eq(billingAccounts.userId, userId));
    const balanceCredits = account.balanceCredits + policy.credits;
    if (!Number.isSafeInteger(balanceCredits)) throw new RangeError("Credit balance overflow");
    await tx.update(billingAccounts).set({ balanceCredits, updatedAt: now.toISOString() }).where(eq(billingAccounts.userId, userId));
    await tx.insert(billingPeriodGrants).values({ id: nanoid(), userId, periodId, grantType: "period_free", credits: policy.credits });
    await tx.insert(billingLedger).values({ id: nanoid(), userId, idempotencyKey: `period_free:${periodId}`, kind: "period_free_grant", deltaCredits: policy.credits, balanceCredits });
    return { granted: true, accessKey: await ensureAccessKeyForUser(tx, userId) };
  });
}

async function lockAccount(tx: BillingTx, userId: string) {
  await tx.insert(billingAccounts).values({ userId }).onDuplicateKeyUpdate({ set: { userId: sql`${billingAccounts.userId}` } });
  const [account] = await tx.select().from(billingAccounts).where(eq(billingAccounts.userId, userId)).for("update");
  return account;
}

export type AgentBillingAttribution = {
  agentRunId: string;
  agentWorkspaceId: string;
  agentSessionId: string | null;
};

export async function reserve(userId: string, reservationId: string, credits: number, attribution?: AgentBillingAttribution) {
  if (!Number.isSafeInteger(credits) || credits <= 0) throw new RangeError("Invalid reservation credits");
  if (!reservationId || reservationId.length > 191) throw new RangeError("Invalid reservation id");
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
    await tx.update(billingAccounts).set({ reservedCredits: account.reservedCredits + credits, updatedAt: new Date().toISOString() }).where(eq(billingAccounts.userId, userId));
    const reservation = { id: reservationId, userId, credits, status: "reserved" as const, ...attribution };
    await tx.insert(billingReservations).values(reservation);
    return reservation;
  });
}

export async function commit(userId: string, reservationId: string, tokens: number) {
  const credits = tokensToCredits(tokens);
  return settle(userId, reservationId, credits, tokens, "committed");
}
export async function refund(userId: string, reservationId: string) {
  return settle(userId, reservationId, 0, 0, "refunded");
}
async function settle(userId: string, reservationId: string, credits: number, tokens: number, status: "committed" | "refunded", audit?: { actorUserId: string; reason: string }) {
  return db.transaction(async (tx) => {
    const account = await lockAccount(tx, userId);
    const [reservation] = await tx.select().from(billingReservations).where(eq(billingReservations.id, reservationId)).for("update");
    if (!reservation || reservation.userId !== userId) throw new Error("Reservation not found");
    if (reservation.status !== "reserved") {
      if (reservation.status !== status || reservation.tokens !== tokens) throw new Error("Reservation settlement conflict");
      return;
    }
    if (credits > reservation.credits) throw new Error("Provider usage exceeded reserved credits; manual reconciliation required");
    const balanceCredits = account.balanceCredits - credits;
    const updatedAt = new Date().toISOString();
    await tx.update(billingAccounts).set({ balanceCredits, reservedCredits: account.reservedCredits - reservation.credits, updatedAt }).where(eq(billingAccounts.userId, userId));
    await tx.update(billingReservations).set({ status, tokens, updatedAt }).where(eq(billingReservations.id, reservationId));
    await tx.insert(billingLedger).values({ id: nanoid(), userId, idempotencyKey: `settle:${reservationId}`, kind: status === "committed" ? "usage" : "refund", deltaCredits: -credits, balanceCredits, tokens, ...audit });
  });
}

export async function listPendingReservations() {
  return db.select().from(billingReservations).where(eq(billingReservations.status, "reserved"))
    .orderBy(billingReservations.createdAt).limit(200);
}

export async function reconcileReservation(input: {
  userId: string; reservationId: string; tokens: number | null; actorUserId: string; reason: string;
}) {
  if (!input.reason.trim()) throw new Error("Reconciliation reason required");
  const credits = input.tokens === null ? 0 : tokensToCredits(input.tokens);
  return settle(input.userId, input.reservationId, credits, input.tokens ?? 0,
    input.tokens === null ? "refunded" : "committed", { actorUserId: input.actorUserId, reason: input.reason });
}

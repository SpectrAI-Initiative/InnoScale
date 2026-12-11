import type { AuthContext } from "@/types/auth";
import { ensurePeriodFreeGrant, getUsage } from "@/lib/billing/ledger";
import { ensureModelApiKeyForUser } from "@/lib/billing/model-api-keys";
import { BillingSuspendedError, InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import type { EligibilityRefusal } from "../deps";

function billingEnforced(): boolean {
  const value = process.env.BILLING_ENFORCEMENT_ENABLED ?? "false";
  if (value !== "true" && value !== "false") {
    throw new Error("Invalid BILLING_ENFORCEMENT_ENABLED");
  }
  return value === "true";
}

/**
 * Billing block the frontend card reads on a 402. Balance is Credit (product
 * unit); `currency` stays a display label the OpenCode shell already understands.
 */
export function billingRefusalBody(input: {
  balanceCredits: number;
  workspaceId?: string;
  since?: string;
}): Record<string, unknown> {
  const rechargeUrl = input.workspaceId
    ? `/workspace/${encodeURIComponent(input.workspaceId)}?view=settings`
    : "/?view=settings";
  return {
    error: "可用额度不足，本次未执行。加额后可重试。",
    code: "billing_rejected",
    billing: {
      status: "insufficient",
      reason: "insufficient_balance",
      balance: String(input.balanceCredits),
      currency: "Credit",
      since: input.since ?? new Date().toISOString(),
      rechargeUrl,
    },
  };
}

/**
 * 402 for a billing account an administrator suspended. The card says the
 * account is suspended (not in arrears); the balance is not the point here.
 */
export function suspendedRefusalBody(input: {
  suspendedAt: string;
  workspaceId?: string;
}): Record<string, unknown> {
  const rechargeUrl = input.workspaceId
    ? `/workspace/${encodeURIComponent(input.workspaceId)}?view=settings`
    : "/?view=settings";
  return {
    error: "计费账户已停用，本次未执行。请联系管理员恢复。",
    code: "billing_rejected",
    billing: {
      status: "suspended",
      reason: "account_suspended",
      since: input.suspendedAt,
      rechargeUrl,
    },
  };
}

/**
 * Control-plane eligibility: period free grant (idempotent) then hard gate on
 * ledger balance. Broker quota (429) is layered on by the caller when wired.
 *
 * Imports only Next-free billing modules so apps/api never pulls `next/*`.
 */
export async function checkBillingEligibility(input: {
  auth: AuthContext;
  workspaceId: string;
  productSessionId: string;
}): Promise<EligibilityRefusal | null> {
  if (!billingEnforced()) return null;

  const userId = input.auth.user.id;
  try {
    await ensurePeriodFreeGrant(userId);
    const usage = await getUsage(userId);
    // Suspension refuses whatever the balance, and before anything else is ensured.
    if (usage.suspendedAt) throw new BillingSuspendedError(usage.suspendedAt, usage.suspendedReason);
    if (usage.balanceCredits <= 0) {
      throw new InsufficientCreditsError(usage.availableCredits, 1);
    }
    // Best-effort per-user TokenHub key; relay may fall back to the platform key.
    void ensureModelApiKeyForUser(userId).catch(() => undefined);
    return null;
  } catch (error) {
    if (error instanceof BillingSuspendedError) {
      return {
        status: 402,
        body: suspendedRefusalBody({ suspendedAt: error.suspendedAt, workspaceId: input.workspaceId }),
      };
    }
    if (error instanceof InsufficientCreditsError) {
      const usage = await getUsage(userId).catch(() => ({
        balanceCredits: 0,
      }));
      return {
        status: 402,
        body: billingRefusalBody({
          balanceCredits: usage.balanceCredits,
          workspaceId: input.workspaceId,
        }),
      };
    }
    throw error;
  }
}

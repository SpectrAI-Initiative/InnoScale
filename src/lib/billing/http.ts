import { NextRequest, NextResponse } from "next/server";
import { withSessionAuth } from "@/lib/auth/session-http";
import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import { billingEnforced, withBillingUser } from "./model";
import { ensurePeriodFreeGrant, getUsage } from "./ledger";

/**
 * Business API wrapper for metered routes:
 * 1) always require login session (withSessionAuth)
 * 2) bind billing ALS user (for per-user TokenHub keys + metering)
 * 3) when enforcement is on, ensure period grant and reject empty balance
 */
export async function billingRequest<T>(
  request: NextRequest,
  work: () => Promise<T>,
): Promise<T | NextResponse> {
  return withSessionAuth(request, async (auth) => {
    if (!billingEnforced()) {
      return withBillingUser(auth.user.id, work);
    }
    try {
      await ensurePeriodFreeGrant(auth.user.id);
      if ((await getUsage(auth.user.id)).availableCredits <= 0) {
        throw new InsufficientCreditsError();
      }
      return await withBillingUser(auth.user.id, work);
    } catch (error) {
      if (error instanceof InsufficientCreditsError) {
        return NextResponse.json({ error: error.message }, { status: 402 });
      }
      throw error;
    }
  });
}

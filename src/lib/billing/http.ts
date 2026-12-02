import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth/server";
import { billingEnforced, withBillingUser } from "./model";
import { ensurePeriodFreeGrant, getUsage, InsufficientCreditsError } from "./ledger";
/** Scope survives asynchronous model calls; no mutable global current user. */
export async function billingRequest<T>(request: NextRequest, work: () => Promise<T>): Promise<T | NextResponse> {
  if (!billingEnforced()) return work();
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    await ensurePeriodFreeGrant(auth.user.id);
    if ((await getUsage(auth.user.id)).availableCredits <= 0) throw new InsufficientCreditsError();
    return await withBillingUser(auth.user.id, work);
  } catch (error) {
    if (error instanceof InsufficientCreditsError) return NextResponse.json({ error: error.message }, { status: 402 });
    throw error;
  }
}

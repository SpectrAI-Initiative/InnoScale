import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth/server";
import { jsonError } from "@/lib/api-errors";
import { ensurePeriodFreeGrant } from "@/lib/billing/ledger";
import { subscriptionView } from "@/lib/billing/presentation";

export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const now = new Date();
    await ensurePeriodFreeGrant(auth.user.id, now);
    return NextResponse.json(await subscriptionView(auth.user.id, now), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("Failed to read billing subscription", error);
    return jsonError("Billing unavailable", 500);
  }
}

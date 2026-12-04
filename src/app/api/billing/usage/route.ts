import { billingPeriodId } from "@/lib/billing/credits";
import { usageView } from "@/lib/billing/presentation";
import { billingDb as db } from "@/lib/billing/database";
import { userAccessKeys } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { decryptAccessKey } from "@/lib/billing/access-keys";
import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth/server";
import { jsonError, jsonException } from "@/lib/api-errors";
import { ensurePeriodFreeGrant, getUsage } from "@/lib/billing/ledger";
import { freeGrantPolicy } from "@/lib/billing/config";
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const now = new Date();
    const range = request.nextUrl.searchParams.get("range");
    const period = request.nextUrl.searchParams.get("period");
    if (range !== null || period !== null) {
      if (range !== null && range !== "7d" && range !== "30d" && range !== "period") {
        return jsonError("Invalid usage range", 400);
      }
      if (period !== null && (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(period)
        || period > billingPeriodId(now) || (range !== null && range !== "period"))) {
        return jsonError("Invalid billing period", 400);
      }
      await ensurePeriodFreeGrant(auth.user.id, now);
      return NextResponse.json(await usageView(auth.user.id, range ?? "period", period ?? undefined, now), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    await ensurePeriodFreeGrant(auth.user.id);
    const [key] = await db.select().from(userAccessKeys).where(eq(userAccessKeys.userId, auth.user.id));
    return NextResponse.json({ ...await getUsage(auth.user.id), freeGrant: freeGrantPolicy(), accessKey: key && !key.revokedAt ? decryptAccessKey(key.encryptedToken, auth.user.id) : null }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return jsonException(error, "Billing unavailable"); }
}

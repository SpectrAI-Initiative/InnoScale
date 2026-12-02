import { db } from "@/lib/db";
import { userAccessKeys } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { decryptAccessKey } from "@/lib/billing/access-keys";
import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth/server";
import { jsonException } from "@/lib/api-errors";
import { ensurePeriodFreeGrant, getUsage } from "@/lib/billing/ledger";
import { freeGrantPolicy } from "@/lib/billing/config";
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    await ensurePeriodFreeGrant(auth.user.id);
    const [key] = await db.select().from(userAccessKeys).where(eq(userAccessKeys.userId, auth.user.id));
    return NextResponse.json({ ...await getUsage(auth.user.id), freeGrant: freeGrantPolicy(), accessKey: key && !key.revokedAt ? decryptAccessKey(key.encryptedToken, auth.user.id) : null }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return jsonException(error, "Billing unavailable"); }
}

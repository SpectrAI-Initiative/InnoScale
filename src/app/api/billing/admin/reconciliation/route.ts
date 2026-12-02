import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/server";
import { jsonError, jsonException } from "@/lib/api-errors";
import { listPendingReservations, reconcileReservation } from "@/lib/billing/ledger";
export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (auth instanceof NextResponse) return auth;
  try { return NextResponse.json({ reservations: await listPendingReservations() }, { headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return jsonException(error, "Cannot list reservations"); }
}
export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (auth instanceof NextResponse) return auth;
  let body;
  try { body = await request.json(); } catch { return jsonError("Invalid JSON", 400); }
  if (!body || typeof body.userId !== "string" || !body.userId || typeof body.reservationId !== "string" || !body.reservationId ||
    typeof body.reason !== "string" || !body.reason.trim() || !(body.tokens === null || (Number.isSafeInteger(body.tokens) && body.tokens >= 0))) {
    return jsonError("userId, reservationId, reason, tokens (integer or null for verified refund) are required", 400);
  }
  try {
    await reconcileReservation({ ...body, actorUserId: auth.user.id });
    return NextResponse.json({ reconciled: true });
  } catch (error) { return jsonException(error, "Reconciliation failed"); }
}

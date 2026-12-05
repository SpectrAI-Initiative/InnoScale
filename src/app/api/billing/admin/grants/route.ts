import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/server";
import { jsonError, jsonException } from "@/lib/api-errors";
import { grantCredits } from "@/lib/billing/ledger";
export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (auth instanceof NextResponse) return auth;
  let body;
  try { body = await request.json(); } catch { return jsonError("Invalid JSON", 400); }
  if (!body || typeof body.userId !== "string" || !body.userId || typeof body.reason !== "string" || !body.reason.trim() ||
    !Number.isSafeInteger(body.credits) || body.credits <= 0 || typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim() || body.idempotencyKey.length > 191) {
    return jsonError("userId, positive integer credits, reason and idempotencyKey are required", 400);
  }
  try {
    return NextResponse.json(await grantCredits(body.userId, body.credits, { actorUserId: auth.user.id, reason: body.reason, idempotencyKey: body.idempotencyKey }), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "Billing user not found") return jsonError(error.message, 404);
    if (error instanceof RangeError) return jsonError(error.message, 409);
    if (error instanceof Error && error.message.includes("Idempotency")) return jsonError(error.message, 409);
    return jsonException(error, "Credit grant failed");
  }
}

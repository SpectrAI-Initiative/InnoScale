import { NextRequest, NextResponse } from "next/server";
import { requireAuth, type AuthContext } from "./server";

/**
 * Unified business-API auth: Cookie / OIDC login session only.
 * Do not accept platform AccessKeys or other Bearer API tokens here.
 *
 * Prefer wrapping route handlers with this (or billingGate.guardRequest, which
 * calls through here) instead of repeating requireAuth in every handler body.
 */
export async function withSessionAuth<T>(
  request: NextRequest,
  work: (auth: AuthContext) => Promise<T>,
): Promise<T | NextResponse> {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  return work(auth);
}

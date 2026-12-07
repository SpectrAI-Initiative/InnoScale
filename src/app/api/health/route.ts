import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** Unauthenticated liveness endpoint for the deployment scripts. */
export async function GET() {
  return NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } },
  );
}

import { NextResponse } from "next/server";
import { getOidcConfig, isKeycloakMode } from "@/lib/auth/oidc/config";
import { isAuthDisabled } from "@/lib/auth/mode";

export function GET() {
  let enabled = false;
  try {
    enabled = !!getOidcConfig() && !isAuthDisabled();
  } catch {
    /* Do not expose configuration details. */
  }
  return NextResponse.json(
    { enabled, managed: isKeycloakMode() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

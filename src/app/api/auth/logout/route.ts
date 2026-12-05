import { keycloakLogoutUrl } from "@/lib/auth/oidc/config";
import { NextRequest, NextResponse } from "next/server";
import { clearAuthCookies, revokeCurrentSession } from "@/lib/auth/server";

export async function POST(request: NextRequest) {
  await revokeCurrentSession(request);
  let logoutUrl: string | null = null;
  try { logoutUrl = keycloakLogoutUrl(); } catch { /* Always revoke the local session. */ }
  const response = NextResponse.json({ success: true, ...(logoutUrl ? { logoutUrl } : {}) });
  clearAuthCookies(response);
  return response;
}

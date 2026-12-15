import { flushTelemetryNow } from "@/lib/telemetry/client";
import { broadcastAuth } from "./auth-broadcast";

/**
 * Browser logout: flush pending UI telemetry before the session cookie is revoked,
 * revoke the app session, tell the other tabs, then follow Keycloak SSO logout
 * when the API returns logoutUrl.
 */
export async function logoutThroughIdentityProvider(fetchImpl: typeof fetch = fetch): Promise<void> {
  await flushTelemetryNow({ reason: "logout", timeoutMs: 800 });
  const res = await fetchImpl("/api/auth/logout", { method: "POST", credentials: "include" });
  const data = (await res.json().catch(() => ({}))) as { logoutUrl?: string; error?: string };
  if (!res.ok) {
    throw new Error(data.error || "Logout failed");
  }
  broadcastAuth({ type: "logout" });
  if (typeof data.logoutUrl === "string" && data.logoutUrl) {
    window.location.assign(data.logoutUrl);
    return;
  }
  window.location.assign("/login");
}

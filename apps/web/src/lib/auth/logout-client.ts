import { clearAllBackgroundLaunches } from "@/features/agent-runtime/background-launches";
import { broadcastAuth } from "./auth-broadcast";

/** Theme auto-confirms Keycloak logout only when this mark is fresh (<30s). */
export const ONEID_LOGOUT_STORAGE_KEY = "innoscale:oneid-logout";

/**
 * Browser logout: revoke the app session, tell the other tabs, mark the
 * Keycloak confirm page for auto-submit, then follow logoutUrl when present.
 */
export async function logoutThroughIdentityProvider(fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl("/api/auth/logout", { method: "POST", credentials: "include" });
  const data = (await res.json().catch(() => ({}))) as { logoutUrl?: string; error?: string };
  if (!res.ok) {
    throw new Error(data.error || "Logout failed");
  }
  clearAllBackgroundLaunches();
  broadcastAuth({ type: "logout" });
  if (typeof data.logoutUrl === "string" && data.logoutUrl) {
    const target = new URL(data.logoutUrl, window.location.href);
    if (target.origin === window.location.origin) {
      try {
        window.sessionStorage.setItem(ONEID_LOGOUT_STORAGE_KEY, String(Date.now()));
      } catch {
        /* Theme still offers native confirmation if storage is unavailable. */
      }
    }
    window.location.assign(data.logoutUrl);
    return;
  }
  window.location.assign("/login?state=innoscale-signed-out");
}

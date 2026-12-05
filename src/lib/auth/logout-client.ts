/**
 * Browser logout: revoke the app session, then follow Keycloak SSO logout when
 * the API returns logoutUrl.
 */
export async function logoutThroughIdentityProvider(fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl("/api/auth/logout", { method: "POST", credentials: "include" });
  const data = (await res.json().catch(() => ({}))) as { logoutUrl?: string; error?: string };
  if (!res.ok) {
    throw new Error(data.error || "Logout failed");
  }
  if (typeof data.logoutUrl === "string" && data.logoutUrl) {
    const target = new URL(data.logoutUrl, window.location.href);
    if (target.origin === window.location.origin) {
      try {
        window.sessionStorage.setItem("innoscale:oneid-logout", String(Date.now()));
      } catch { /* OneID still offers its confirmation if storage is unavailable. */ }
    }
    window.location.assign(data.logoutUrl);
    return;
  }
  window.location.assign("/");
}

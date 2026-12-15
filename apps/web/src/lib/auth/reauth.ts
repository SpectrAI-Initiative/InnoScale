import { flushTelemetryBeacon } from "@/lib/telemetry/client";

/**
 * The trip back to sign-in when the app session ends while the user is working.
 * The page is reloaded by the identity provider round trip, so the reason is
 * parked in `sessionStorage` and turned into a notice when the user is back.
 */
const FLAG = "innoscale:reauth";

export function markReauthentication(): void {
  try {
    sessionStorage.setItem(FLAG, "1");
  } catch {
    // Storage can be unavailable (private mode); the notice is optional.
  }
}

/** True once per sign-in trip: the user was sent away because the session ended. */
export function takeReauthenticationMark(): boolean {
  try {
    const marked = sessionStorage.getItem(FLAG) === "1";
    sessionStorage.removeItem(FLAG);
    return marked;
  } catch {
    return false;
  }
}

/** Sends the browser to the login entry, to come back to `next` signed in again. */
export function beginReauthentication(next: string): void {
  flushTelemetryBeacon("reauth");
  markReauthentication();
  window.location.replace(`/login?next=${encodeURIComponent(next)}`);
}

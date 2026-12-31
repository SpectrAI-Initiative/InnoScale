import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { useSWRConfig } from "swr";
import { toast } from "sonner";
import { useTranslations } from "@/i18n";
import { clearAllBackgroundLaunches } from "@/features/agent-runtime/background-launches";
import { subscribeAuthBroadcast, broadcastAuth } from "@/lib/auth/auth-broadcast";
import { SIGNED_OUT_OIDC_STATE } from "@/lib/auth/constants";
import { markReauthentication, takeReauthenticationMark } from "@/lib/auth/reauth";
import { useAuthUser } from "@/lib/hooks/use-auth";

/** Pages that make sense without a session. `/` is the signed-out conversation shell. */
const PUBLIC_PATHS = new Set(["/", "/login", "/register"]);

/**
 * Keeps the login state of this tab in step with the session and with the other
 * tabs (see lib/auth/auth-broadcast.ts):
 *   - when the session ends under the user, the other tabs hear it and this one
 *     is sent to the login entry by `RequireAuth`, with a mark so the user is
 *     told on return;
 *   - when the user signed out or the session ended in another tab, this tab
 *     stops showing a signed-in page right away and goes to the guest shell
 *     (not `/login`, which would immediately restart OIDC while SSO may still
 *     be alive);
 *   - back from a sign-in trip that the shell started, it says why.
 */
export function AuthSync() {
  const { user, expired, isLoading, isAuthDisabled, mutate } = useAuthUser();
  const { mutate: mutateGlobal } = useSWRConfig();
  const location = useLocation();
  const navigate = useNavigate();
  const t = useTranslations("agentRuntime");
  const announcedExpiry = useRef(false);
  /** Whether this tab showed a signed-in page, and whether the user ended that in another tab. */
  const hadUser = useRef(false);
  const lastUserIdRef = useRef<string | null>(null);
  const signedOutElsewhere = useRef(false);

  useEffect(() => {
    if (!user) return;
    if (lastUserIdRef.current && lastUserIdRef.current !== user.id) {
      // Account switched in the same SPA session: purge module-level launches & cached data.
      clearAllBackgroundLaunches();
      void mutateGlobal(() => true, undefined, { revalidate: false });
    }
    lastUserIdRef.current = user.id;
    hadUser.current = true;
    signedOutElsewhere.current = false;
  }, [user, mutateGlobal]);

  // The sign-in trip reloaded the page; the mark survives it, sessionStorage does not collide across tabs.
  useEffect(() => {
    if (isLoading || !user || isAuthDisabled) return;
    if (takeReauthenticationMark()) toast.success(t("reauthenticated"));
  }, [isLoading, user, isAuthDisabled, t]);

  useEffect(() => {
    if (!expired || isAuthDisabled) return;
    if (PUBLIC_PATHS.has(location.pathname)) return;
    if (!announcedExpiry.current) {
      announcedExpiry.current = true;
      // `RequireAuth` sends this tab to the login entry; the others hear it here.
      broadcastAuth({ type: "session-expired" });
      // Worth an announcement on return only when the session ended under the user: not on a page
      // opened while already signed out, and not after a sign-out the user chose in another tab.
      if (hadUser.current && !signedOutElsewhere.current) markReauthentication();
    }
  }, [expired, isAuthDisabled, location.pathname]);

  useEffect(() => {
    return subscribeAuthBroadcast((message) => {
      if (message.type === "logout") {
        signedOutElsewhere.current = true;
        lastUserIdRef.current = null;
        clearAllBackgroundLaunches();
        // The cookie is gone for every tab: drop the cached user and SWR caches instead of waiting for a refresh.
        void mutate(undefined, { revalidate: false });
        void mutateGlobal(() => true, undefined, { revalidate: false });
        // Avoid RequireAuth → /login → oidc/start while Keycloak SSO logout is still in flight.
        if (!PUBLIC_PATHS.has(location.pathname)) {
          navigate(`/?signed_out=1&state=${SIGNED_OUT_OIDC_STATE}`, { replace: true });
        }
        return;
      }
      // The session ended elsewhere; this tab shares the cookie, so ask again now.
      void mutate();
    });
  }, [location.pathname, mutate, mutateGlobal, navigate]);

  return null;
}

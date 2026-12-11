import { Navigate, useSearchParams } from "react-router";
import { GuestHome } from "@/components/shell/guest-home";
import { WelcomeScreen } from "@/components/shell/welcome-screen";
import { useTranslations } from "@/i18n";
import { useAuthUser } from "@/lib/hooks/use-auth";
import { useWorkspaceRoots } from "@/lib/hooks/use-workspace-roots";
import { useWorkspaces } from "@/lib/hooks/use-workspaces";
import { latestWorkspacePath } from "@/lib/workspaces/landing";

/** Rewrites gateway `/?oneid=continue&key=...` into the same-origin action-token frame URL. */
function resolveOneIdActionHref(searchParams: URLSearchParams): string | undefined {
  if (searchParams.get("oneid") !== "continue" || !searchParams.get("key")) {
    return undefined;
  }
  const query = new URLSearchParams();
  for (const [key, value] of searchParams.entries()) {
    if (key !== "oneid") query.set(key, value);
  }
  return `/auth/realms/innoscale/login-actions/action-token?${query}`;
}

/**
 * `/` stays a real route. Signed-out visitors see the conversation shell and
 * only leave for login when they choose to. A signed-in user who already has
 * a workspace goes into the latest one. The create-workspace form is only for
 * an account that has none. A failed list must not look like an empty account.
 */
export function HomePage() {
  const t = useTranslations("shell");
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, isAuthDisabled, isLoading: authLoading } = useAuthUser();
  const oneIdActionHref = resolveOneIdActionHref(searchParams);

  if (oneIdActionHref) {
    return <GuestHome authHref={oneIdActionHref} onDismissAuth={() => setSearchParams({}, { replace: true })} />;
  }

  // Email action links land here after the gateway rewrites a top-level
  // navigation to /?oneid=continue&key=... . Open the same-origin auth card
  // with the original Keycloak action-token URL; Desktop Keycloak must not
  // replace the whole page (it would loop back through this rewrite).
  if (searchParams.get("oneid") === "continue" && searchParams.get("key")) {
    const query = new URLSearchParams();
    for (const [key, value] of searchParams.entries()) {
      if (key !== "oneid") query.set(key, value);
    }
    return <GuestHome authHref={`/auth/realms/innoscale/login-actions/action-token?${query}`} />;
  }

  if (authLoading) {
    return <main className="grid h-screen place-items-center text-sm text-muted-foreground">{t("loading")}</main>;
  }
  if (!isAuthDisabled && !user) return <GuestHome />;
  return <SignedInHome />;
}

function SignedInHome() {
  const t = useTranslations("shell");
  const roots = useWorkspaceRoots();
  const { workspaces, isLoading, error, mutate } = useWorkspaces();

  if (isLoading) {
    return <main className="grid h-screen place-items-center text-sm text-muted-foreground">{t("loading")}</main>;
  }

  if (error) {
    return (
      <main className="flex h-screen flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <p>{t("workspaceListLoadFailed")}</p>
        <button type="button" className="underline underline-offset-4" onClick={() => void mutate()}>{t("retry")}</button>
      </main>
    );
  }

  const destination = latestWorkspacePath(workspaces);
  if (destination) return <Navigate to={destination} replace />;
  return <WelcomeScreen workspaceRoots={roots} />;
}

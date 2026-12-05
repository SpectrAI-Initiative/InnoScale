import { buildAuthPageHref, parseCliHandoffParams, resolveSafeRedirectPath } from "../cli-handoff";

export const ACCOUNT_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type AccountAction = "login" | "register";

export function accountEntryHref(action: AccountAction, source: URLSearchParams, email?: string) {
  const url = new URL(buildAuthPageHref(`/${action}`, source), "https://innoscale.local");
  if (email) url.searchParams.set("email", email);
  return url.pathname + url.search;
}

/** Full-page OIDC start URL. Credential UI stays on Keycloak; the app only resumes after callback. */
export function buildIdentityStartHref(
  action: AccountAction,
  source: URLSearchParams,
  email?: string,
) {
  const destination = resolveSafeRedirectPath(source.get("next"), "/enter");
  const onboarding = new URLSearchParams({ register: "complete", next: destination });
  const params = new URLSearchParams({
    next: parseCliHandoffParams(source)
      ? accountEntryHref("login", source)
      : action === "register" ? `/enter?${onboarding}` : destination,
  });
  if (action === "register") params.set("action", "register");
  if (email) params.set("email", email);
  return `/api/auth/oidc/start?${params}`;
}

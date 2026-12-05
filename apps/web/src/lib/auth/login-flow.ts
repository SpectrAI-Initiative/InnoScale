import type { PublicUser } from "@/types/auth";
import { resolveRoleAwareRedirectPath } from "./redirect-policy";

type SearchParamSource = Pick<URLSearchParams, "get">;

/**
 * Where the browser goes to start sign-in. The control plane owns the OIDC
 * handshake; the frontend only navigates there and carries `next`.
 */
export function identityStartHref(
  searchParams: SearchParamSource,
  action: "login" | "register" = "login",
): string {
  const params = new URLSearchParams();
  if (action === "register") params.set("action", "register");
  const next = searchParams.get("next");
  if (next) params.set("next", next);
  const query = params.toString();
  return `/api/auth/oidc/start${query ? `?${query}` : ""}`;
}

/** Where to land after the identity provider returns the user to the app. */
export function resolvePostLoginPath(
  next: string | null,
  role: PublicUser["role"],
): string {
  return resolveRoleAwareRedirectPath(next, role, "/");
}

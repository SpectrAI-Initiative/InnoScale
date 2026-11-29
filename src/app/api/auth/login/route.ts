import { isAuthDisabled } from "@/lib/auth/mode";
import { jsonError } from "@/lib/api-errors";

/**
 * Local password login is removed. Identity is hosted by Keycloak; browsers
 * must enter through /login → OIDC start.
 */
export async function POST() {
  if (isAuthDisabled()) {
    return jsonError("Authentication is disabled", 403);
  }
  return jsonError("Password login is disabled. Use the identity provider.", 403);
}

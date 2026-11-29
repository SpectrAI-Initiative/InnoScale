import { isAuthDisabled } from "@/lib/auth/mode";
import { jsonError } from "@/lib/api-errors";

/**
 * Local password registration is removed. Registration happens on Keycloak
 * (/login? → OIDC start with action=register).
 */
export async function POST() {
  if (isAuthDisabled()) {
    return jsonError("Authentication is disabled", 403);
  }
  return jsonError("Password registration is disabled. Use the identity provider.", 403);
}

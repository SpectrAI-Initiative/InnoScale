import type { AuthContext } from "@/types/auth";
import type { RuntimeSession } from "../runtime-sessions";

/**
 * A binding is visible to the owner recorded on it or to an admin. The owner is
 * the workspace owner, so an admin binding another user's workspace does not
 * make the admin the owner; with AUTH_MODE=disabled the anonymous admin passes.
 */
export function mayAccessBinding(auth: AuthContext, session: RuntimeSession): boolean {
  return auth.user.role === "admin" || auth.user.id === session.ownerUserId;
}

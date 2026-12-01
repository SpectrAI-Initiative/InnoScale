import type { FastifyRequest } from "fastify";
import { getAuthContextFromToken } from "@/lib/auth/session-context";
import { readSessionTokenFromCookieHeader } from "@/lib/auth/session-token";
import type { AuthContext } from "@/types/auth";

/**
 * Resolves the `INNOSCALE_session*` cookies on a control-plane request through
 * the same database-backed lookup the Next routes use, so revoked sessions are
 * rejected here exactly as they are there.
 */
export function authenticateRequest(request: FastifyRequest): Promise<AuthContext | null> {
  return getAuthContextFromToken(readSessionTokenFromCookieHeader(request.headers.cookie));
}

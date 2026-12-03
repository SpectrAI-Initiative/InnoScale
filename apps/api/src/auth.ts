import type { FastifyRequest } from "fastify";
import { isAuthDisabled } from "@/lib/auth/mode";
import { verifySessionSignature } from "@/lib/auth/session-signature";
import { getAuthContextFromToken } from "@/lib/auth/session-context";
import {
  readSessionSignatureFromCookieHeader,
  readSessionTokenFromCookieHeader,
} from "@/lib/auth/session-token";
import type { AuthContext } from "@/types/auth";

type SessionLookup = (
  token: string | null | undefined,
) => Promise<AuthContext | null>;

/** The session token when its `INNOSCALE_session_sig` cookie matches, else null. */
export function readVerifiedSessionToken(cookieHeader: string | undefined): string | null {
  const token = readSessionTokenFromCookieHeader(cookieHeader);
  const signature = readSessionSignatureFromCookieHeader(cookieHeader);
  if (!token || !signature) return null;
  return verifySessionSignature(token, signature) ? token : null;
}

/**
 * Resolves the `INNOSCALE_session*` cookies on a control-plane request through
 * the same database-backed lookup the Next routes use, so revoked sessions are
 * rejected here exactly as they are there.
 *
 * Control-plane routes are reached without passing the Next middleware, which
 * is where the signature cookie is normally checked. So a token without a
 * matching `INNOSCALE_session_sig` is treated as no session here. With
 * AUTH_MODE=disabled there are no cookies to check.
 */
export function createRequestAuthenticator(lookup: SessionLookup = getAuthContextFromToken) {
  return async function authenticateRequest(
    request: FastifyRequest,
  ): Promise<AuthContext | null> {
    if (isAuthDisabled()) {
      return lookup(null);
    }
    const token = readVerifiedSessionToken(request.headers.cookie);
    return token ? lookup(token) : null;
  };
}

export const authenticateRequest = createRequestAuthenticator();

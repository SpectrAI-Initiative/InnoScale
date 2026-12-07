import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { userSessions } from "@/lib/db/schema";
import { AUTH_SESSION_DAYS, AUTH_SESSION_REFRESH_DAYS } from "./constants";
import { isAuthDisabled } from "./mode";
import { createRawSessionToken, hashSessionToken } from "./session-token";

/**
 * Session rows and expiry. No Next types: the Fastify control plane and the
 * Next route wrappers both call these.
 */

function sessionDurationMs(): number {
  return AUTH_SESSION_DAYS * 24 * 60 * 60 * 1000;
}

function sessionRefreshMs(): number {
  return AUTH_SESSION_REFRESH_DAYS * 24 * 60 * 60 * 1000;
}

export function getSessionExpiresAt(): string {
  return new Date(Date.now() + sessionDurationMs()).toISOString();
}

export async function createAuthSession(userId: string): Promise<{
  token: string;
  expiresAt: string;
}> {
  const token = createRawSessionToken();
  const expiresAt = getSessionExpiresAt();
  const now = new Date().toISOString();

  await db.insert(userSessions).values({
    id: nanoid(),
    userId,
    tokenHash: hashSessionToken(token),
    expiresAt,
    lastSeenAt: now,
    createdAt: now,
  });

  return { token, expiresAt };
}

/** Marks the session for this raw token revoked. A missing token is a no-op. */
export async function revokeSessionByToken(token: string | null | undefined): Promise<void> {
  if (isAuthDisabled() || !token) return;

  await db
    .update(userSessions)
    .set({ revokedAt: new Date().toISOString() })
    .where(eq(userSessions.tokenHash, hashSessionToken(token)));
}

/**
 * Slides the session forward when it is inside the refresh window.
 * Returns the cookie material to write, or null when the current cookies stay.
 * The JSON body of `/api/auth/me` keeps the previous `expiresAt`.
 */
export async function refreshAuthSessionExpiry(auth: {
  token: string;
  session: { id: string; expiresAt: string };
}): Promise<{ token: string; expiresAt: string } | null> {
  if (isAuthDisabled()) return null;

  const expiresAtMs = new Date(auth.session.expiresAt).getTime();
  if (expiresAtMs - Date.now() > sessionRefreshMs()) return null;

  const nextExpiresAt = getSessionExpiresAt();
  await db
    .update(userSessions)
    .set({
      expiresAt: nextExpiresAt,
      lastSeenAt: new Date().toISOString(),
    })
    .where(eq(userSessions.id, auth.session.id));

  return { token: auth.token, expiresAt: nextExpiresAt };
}

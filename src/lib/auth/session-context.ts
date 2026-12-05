import { and, eq, gt, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { userSessions, users } from "@/lib/db/schema";
import type { AuthContext, PublicUser } from "@/types/auth";
import { ANONYMOUS_AUTH_CONTEXT, isAuthDisabled } from "./mode";
import { hashSessionToken } from "./session-token";

export function toPublicUser(user: typeof users.$inferSelect): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatar: user.avatar,
    role: user.role,
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

/**
 * Resolves a raw session token to the authenticated user and session.
 * Pure with respect to the transport: the token comes in as a string, so
 * Fastify handlers can share the exact lookup the Next routes use.
 * Returns null for a missing, revoked, expired, or deactivated session.
 */
export async function getAuthContextFromToken(
  token: string | null | undefined,
): Promise<AuthContext | null> {
  if (isAuthDisabled()) {
    return ANONYMOUS_AUTH_CONTEXT;
  }

  if (!token) {
    return null;
  }

  const now = new Date().toISOString();
  const [row] = await db
    .select({
      session: userSessions,
      user: users,
    })
    .from(userSessions)
    .innerJoin(users, eq(userSessions.userId, users.id))
    .where(
      and(
        eq(userSessions.tokenHash, hashSessionToken(token)),
        isNull(userSessions.revokedAt),
        gt(userSessions.expiresAt, now),
        eq(users.isActive, true),
      ),
    )
    .limit(1);

  if (!row) {
    return null;
  }

  const lastSeenAt = row.session.lastSeenAt;
  const shouldTouch =
    !lastSeenAt ||
    Date.now() - new Date(lastSeenAt).getTime() > 10 * 60 * 1000;

  if (shouldTouch) {
    await db
      .update(userSessions)
      .set({ lastSeenAt: now })
      .where(eq(userSessions.id, row.session.id));
  }

  return {
    user: toPublicUser(row.user),
    session: {
      id: row.session.id,
      expiresAt: row.session.expiresAt,
    },
    token,
  };
}

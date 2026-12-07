import { and, eq, isNull, or } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ownedWorkspaceFilter } from "@/lib/auth/workspace-access";
import { isAuthDisabled } from "@/lib/auth/mode";
import { db } from "@/lib/db";
import { deepResearchSessions, skills, workspaces } from "@/lib/db/schema";
import type { AuthContext } from "@/types/auth";
import { requireUser as requireAuthenticatedUser, sendError, type ProductRouteOptions } from "./http";

/** Alias kept for plugins that named the options type before it lived in http.ts. */
export type ProductPluginOptions = ProductRouteOptions;

export interface AccessDenial {
  status: number;
  error: string;
}

export function isDenial(value: AuthContext | AccessDenial): value is AccessDenial {
  return "status" in value && "error" in value && !("user" in value);
}

/** Denial-style auth used by profile routes: the reply is written by `sendDenial`. */
export async function requireUser(
  request: FastifyRequest,
  options: ProductPluginOptions,
): Promise<AuthContext | AccessDenial> {
  const auth = await options.authenticate(request);
  if (!auth) return { status: 401, error: "Unauthorized" };
  return auth;
}

export function sendDenial(reply: FastifyReply, denial: AccessDenial) {
  return sendError(reply, denial.status, denial.error);
}

/** Same rule as `ownedSkillFilter` in ownership.ts. That module imports Next. */
export function ownedSkillFilter(auth: AuthContext) {
  if (isAuthDisabled() || auth.user.role === "admin") return undefined;
  return or(eq(skills.ownerUserId, auth.user.id), isNull(skills.ownerUserId));
}

export async function requireSkillRow(auth: AuthContext, skillId: string, reply: FastifyReply) {
  const [skill] = await db
    .select()
    .from(skills)
    .where(and(eq(skills.id, skillId), ownedSkillFilter(auth)))
    .limit(1);
  if (!skill) {
    await sendError(reply, 403, "Skill access denied");
    return null;
  }
  return skill;
}

export async function requireDeepResearchRow(auth: AuthContext, sessionId: string, reply: FastifyReply) {
  const [row] = await db
    .select({ session: deepResearchSessions })
    .from(deepResearchSessions)
    .innerJoin(workspaces, eq(deepResearchSessions.workspaceId, workspaces.id))
    .where(and(eq(deepResearchSessions.id, sessionId), ownedWorkspaceFilter(auth)))
    .limit(1);
  if (!row) {
    await sendError(reply, 403, "Session access denied");
    return null;
  }
  return row.session;
}

export async function requireAdmin(
  options: ProductRouteOptions,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthContext | null> {
  const auth = await requireAuthenticatedUser(options, request, reply);
  if (!auth) return null;
  if (auth.user.role !== "admin") {
    await sendError(reply, 403, "Admin access required");
    return null;
  }
  return auth;
}

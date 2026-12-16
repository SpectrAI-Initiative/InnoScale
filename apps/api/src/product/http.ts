import type { FastifyReply, FastifyRequest } from "fastify";
import { serializeSetCookie, type CookieOptions } from "@/lib/auth/session-cookies";
import { findOwnedWorkspace } from "@/lib/auth/workspace-access";
import type { workspaces } from "@/lib/db/schema";
import { isAgentHistoryRequestError } from "@/lib/storage/agent-history";
import type { AuthContext } from "@/types/auth";
import type { AppDeps } from "../deps";

/** Why deleting a product session must stop before the COS row is removed. */
export interface SessionCloseRefusal {
  status: number;
  error: string;
  code: string;
}

export interface ProductRouteOptions {
  authenticate: AppDeps["authenticate"];
  /**
   * Release the session's sandbox and drop its runtime binding. Called only
   * after the session is known to be deletable. A refusal keeps the COS row.
   * Absent means the route only deletes history (tests that do not mount deps).
   */
  closeProductSession?: (input: {
    userId: string;
    workspaceId: string;
    sessionId: string;
  }) => Promise<SessionCloseRefusal | null>;
  /**
   * Cascade-release sandboxes, drop runtime bindings, and remove COS history
   * before a workspace row is deleted (U42).
   */
  closeWorkspace?: (input: {
    userId: string;
    ownerUserId: string;
    workspaceId: string;
  }) => Promise<void>;
}

export function sendJson(reply: FastifyReply, status: number, body: unknown) {
  return reply.code(status).send(body);
}

/**
 * JSON error. Accepts either `(reply, message, status)` or `(reply, status, message)`
 * so callers written both ways keep working.
 */
export function sendError(
  reply: FastifyReply,
  messageOrStatus: string | number,
  statusOrMessage: number | string,
) {
  // Callers use both (reply, status, message) and (reply, message, status).
  let status: number;
  let error: string;
  if (typeof messageOrStatus === "number") {
    status = messageOrStatus;
    error = String(statusOrMessage);
  } else {
    error = messageOrStatus;
    status = typeof statusOrMessage === "number" ? statusOrMessage : 500;
  }
  return reply.code(status).send({ error });
}

export async function readJson<T = unknown>(request: FastifyRequest): Promise<T> {
  if (request.body !== undefined && request.body !== null) return request.body as T;
  return {} as T;
}

export function setCookie(reply: FastifyReply, name: string, value: string, options: CookieOptions): void {
  // Fastify appends repeated Set-Cookie headers.
  reply.header("Set-Cookie", serializeSetCookie(name, value, options));
}

/** Expires one cookie. Pass the same path and flags the cookie was set with. */
export function clearCookie(reply: FastifyReply, name: string, options: CookieOptions): void {
  setCookie(reply, name, "", {
    ...options,
    expires: options.expires ?? new Date(0),
    maxAge: options.maxAge ?? 0,
  });
}

/** 307 by default so a login redirect does not change a GET into a POST. */
export function redirect(reply: FastifyReply, location: string, status = 307): FastifyReply {
  reply.header("Cache-Control", "no-store");
  reply.header("Referrer-Policy", "no-referrer");
  return reply.code(status).header("Location", location).send();
}

/** Same 401 the Next `requireAuth` helper returns. The caller stops when this is null. */
export async function requireUser(
  options: ProductRouteOptions,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthContext | null> {
  const auth = await options.authenticate(request);
  if (!auth) {
    await sendError(reply, 401, "Unauthorized");
    return null;
  }
  return auth;
}

/** Same 403 `requireWorkspaceAccess` returns when the row is missing or not owned. */
export async function requireWorkspace(
  auth: AuthContext,
  workspaceId: string,
  reply: FastifyReply,
): Promise<typeof workspaces.$inferSelect | null> {
  const workspace = await findOwnedWorkspace(auth, workspaceId);
  if (!workspace) {
    await sendError(reply, 403, "Workspace access denied");
    return null;
  }
  return workspace;
}

/** Mirrors `jsonException`: an "Access denied" message is 403, everything else 500. */
export function exceptionStatus(error: unknown, fallback: string): { status: number; error: string } {
  const message = error instanceof Error ? error.message : fallback;
  const status = message.includes("Access denied") ? 403 : 500;
  return { status, error: message };
}

/** Mirrors `agentHistoryError` without importing the Next response helper. */
export function agentHistoryStatus(error: unknown, fallback: string): { status: number; error: string } {
  if (isAgentHistoryRequestError(error)) {
    return { status: 400, error: error.message };
  }
  if (error instanceof Error && error.message.includes("COS_BUCKET")) {
    return { status: 503, error: "Agent history storage is not configured" };
  }
  return exceptionStatus(error, fallback);
}

/** The settings route reports every failure as 500 with the error message. */
export function settingsStatus(error: unknown, fallback: string): { status: number; error: string } {
  return {
    status: 500,
    error: error instanceof Error ? error.message : fallback,
  };
}

export function objectBody(request: FastifyRequest): Record<string, unknown> {
  const body = request.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

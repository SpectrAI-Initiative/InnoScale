import type { FastifyInstance, FastifyReply } from "fastify";
import { AUTH_SESSION_COOKIE, AUTH_SESSION_SIGNATURE_COOKIE } from "@/lib/auth/constants";
import { signSessionToken } from "@/lib/auth/session-signature";
import type { AuthContext } from "@/types/auth";
import type { AppDeps } from "../deps";

/**
 * What the workspace page of apps/web asks for before it reaches the runtime
 * view: who is signed in, the workspaces, and the sessions of one workspace.
 * Smoke only (`scripts/opencode-smoke.sh browser`): in-memory, and the first
 * fixture user is signed in for anyone who is not, so a browser reaches the
 * workspace without Keycloak. Never part of `dist` or of the image.
 */
export interface SmokePagesOptions {
  authenticate: AppDeps["authenticate"];
  users: AuthContext[];
  /** Session token of each fixture user, by user id; the script signs the same values. */
  tokens: Record<string, string>;
  workspaces: Array<{ id: string; folderPath: string; ownerUserId: string }>;
  /** Product sessions that exist in Agent History, as `ownerUserId/workspaceId/productSessionId`. */
  productSessions: string[];
}

const NOW = "2026-12-01T00:00:00.000Z";
const COOKIE = "Path=/; HttpOnly; SameSite=Lax";

function notFound(reply: FastifyReply, what: string): FastifyReply {
  return reply.code(404).send({ error: `${what} not found` });
}

export async function registerSmokePages(app: FastifyInstance, options: SmokePagesOptions): Promise<void> {
  const mayUse = (auth: AuthContext, workspace: { ownerUserId: string }) =>
    auth.user.role === "admin" || auth.user.id === workspace.ownerUserId;

  const sessionsOf = (ownerUserId: string, workspaceId: string) =>
    options.productSessions
      .filter((key) => key.startsWith(`${ownerUserId}/${workspaceId}/`))
      .map((key) => key.slice(ownerUserId.length + workspaceId.length + 2))
      .map((id, index) => ({ id, name: `Smoke session ${index + 1}`, createdAt: NOW, updatedAt: NOW, messageCount: 0 }));

  // The shape of the Next app's route: apps/web reads `session.expiresAt` without a guard.
  const me = (auth: AuthContext) => ({ user: auth.user, session: auth.session, authMode: "local", isAuthDisabled: false });

  app.get("/api/auth/me", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (auth) return me(auth);
    // Not signed in: the first fixture user it is, with the cookies the real auth checks.
    const [id, token] = Object.entries(options.tokens)[0];
    const fixture = options.users.find((entry) => entry.user.id === id);
    if (!fixture || !token) return notFound(reply, "fixture user");
    // The attributes the Next app gives them (src/lib/auth/server.ts), minus Secure: this runs on http.
    reply.header("set-cookie", [
      `${AUTH_SESSION_COOKIE}=${encodeURIComponent(token)}; ${COOKIE}`,
      `${AUTH_SESSION_SIGNATURE_COOKIE}=${encodeURIComponent(signSessionToken(token))}; ${COOKIE}`,
    ]);
    return me(fixture);
  });

  const view = (workspace: { id: string; folderPath: string; ownerUserId: string }) => ({
    id: workspace.id,
    name: workspace.id === "ws-smoke" ? "Smoke research" : "Smoke other",
    folderPath: workspace.folderPath,
    description: null,
    isGitRepo: false,
    gitRemoteUrl: null,
    lastOpenedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });

  app.get("/api/workspaces", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (!auth) return notFound(reply, "workspace");
    return options.workspaces.filter((workspace) => mayUse(auth, workspace)).map(view);
  });

  app.get("/api/workspaces/:workspaceId", async (request, reply) => {
    const auth = await options.authenticate(request);
    const workspace = options.workspaces.find((entry) => entry.id === (request.params as { workspaceId: string }).workspaceId);
    if (!auth || !workspace || !mayUse(auth, workspace)) return notFound(reply, "workspace");
    return { ...view(workspace), sourceCount: 0, noteCount: 0 };
  });

  app.get("/api/workspaces/:workspaceId/agent-sessions", async (request, reply) => {
    const auth = await options.authenticate(request);
    const workspaceId = (request.params as { workspaceId: string }).workspaceId;
    const workspace = options.workspaces.find((entry) => entry.id === workspaceId);
    if (!auth || !workspace || !mayUse(auth, workspace)) return notFound(reply, "workspace");
    const sessions = sessionsOf(workspace.ownerUserId, workspaceId);
    return { sessions, activeSessionId: sessions[0]?.id ?? "", migratable: false };
  });
}

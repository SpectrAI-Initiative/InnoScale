import type { FastifyPluginAsync } from "fastify";
import type { UIMessage } from "ai";
import { withReplyUsage } from "@/lib/billing/reply-usage-types";
import {
  AgentHistoryRequestError,
  assertHistoryId,
  getAgentHistoryStore,
  historyOwnerId,
} from "@/lib/storage/agent-history";
import {
  agentHistoryStatus,
  objectBody,
  requireUser,
  requireWorkspace,
  sendError,
  type ProductRouteOptions,
} from "./http";

type SessionParams = { workspaceId: string; sessionId: string };
type WorkspaceParams = { workspaceId: string };

type IncomingSession = {
  id?: unknown;
  name?: unknown;
  createdAt?: unknown;
  messages?: unknown;
};

/**
 * Agent History routes for `/api/workspaces/:workspaceId/agent-sessions`.
 * Reply-usage enrichment is loaded lazily so building the app does not open
 * the billing database.
 */
export const agentSessionsPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  async function fail(reply: Parameters<typeof sendError>[0], error: unknown, fallback: string) {
    const failure = agentHistoryStatus(error, fallback);
    return sendError(reply, failure.status, failure.error);
  }

  app.get<{ Params: WorkspaceParams }>("/api/workspaces/:workspaceId/agent-sessions", async (request, reply) => {
    try {
      const { workspaceId } = request.params;
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;

      const listed = await getAgentHistoryStore().listSessions(historyOwnerId(workspace), workspaceId);
      return reply.send(listed);
    } catch (error) {
      return fail(reply, error, "Failed to list agent sessions");
    }
  });

  app.post<{ Params: WorkspaceParams }>("/api/workspaces/:workspaceId/agent-sessions", async (request, reply) => {
    try {
      const { workspaceId } = request.params;
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;

      const body = objectBody(request);
      const name = typeof body.name === "string" ? body.name : undefined;
      const created = await getAgentHistoryStore().createSession(historyOwnerId(workspace), workspaceId, name);
      return reply.code(201).send(created);
    } catch (error) {
      return fail(reply, error, "Failed to create agent session");
    }
  });

  app.patch<{ Params: WorkspaceParams }>("/api/workspaces/:workspaceId/agent-sessions", async (request, reply) => {
    try {
      const { workspaceId } = request.params;
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;

      const body = objectBody(request);
      const activeSessionId = typeof body.activeSessionId === "string" ? body.activeSessionId.trim() : "";
      if (!activeSessionId) return sendError(reply, 400, "activeSessionId is required");

      const updated = await getAgentHistoryStore().setActiveSession(
        historyOwnerId(workspace),
        workspaceId,
        activeSessionId,
      );
      return reply.send(updated);
    } catch (error) {
      return fail(reply, error, "Failed to update active agent session");
    }
  });

  app.post<{ Params: WorkspaceParams }>(
    "/api/workspaces/:workspaceId/agent-sessions/migrate",
    async (request, reply) => {
      try {
        const { workspaceId } = request.params;
        const auth = await requireUser(options, request, reply);
        if (!auth) return;
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;

        const body = objectBody(request);
        if (!Array.isArray(body.sessions)) return sendError(reply, 400, "sessions is required");

        const sessions = (body.sessions as IncomingSession[]).flatMap((session) => {
          if (typeof session.id !== "string" || typeof session.name !== "string") return [];
          return [{
            id: session.id,
            name: session.name,
            createdAt: typeof session.createdAt === "string" ? session.createdAt : undefined,
            messages: Array.isArray(session.messages) ? session.messages as UIMessage[] : [],
          }];
        });
        const result = await getAgentHistoryStore().migrateIfEmpty(historyOwnerId(workspace), workspaceId, {
          sessions,
          activeSessionId: typeof body.activeSessionId === "string" ? body.activeSessionId : undefined,
        });
        return reply.send(result);
      } catch (error) {
        return fail(reply, error, "Failed to migrate agent sessions");
      }
    },
  );

  app.get<{ Params: SessionParams }>(
    "/api/workspaces/:workspaceId/agent-sessions/:sessionId",
    async (request, reply) => {
      try {
        const { workspaceId, sessionId } = request.params;
        const auth = await requireUser(options, request, reply);
        if (!auth) return;
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;

        const record = await getAgentHistoryStore().getSession(
          historyOwnerId(workspace),
          workspaceId,
          sessionId,
        );
        const { loadAgentReplyUsage } = await import("@/lib/billing/agent-reply-usage");
        const messages = await loadAgentReplyUsage(auth.user.id, workspaceId, sessionId, record.messages);
        return reply.send({ ...record, messages });
      } catch (error) {
        return fail(reply, error, "Failed to load agent session");
      }
    },
  );

  app.put<{ Params: SessionParams }>(
    "/api/workspaces/:workspaceId/agent-sessions/:sessionId",
    async (request, reply) => {
      try {
        const { workspaceId, sessionId } = request.params;
        const auth = await requireUser(options, request, reply);
        if (!auth) return;
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;

        const body = objectBody(request);
        if (!Array.isArray(body.messages)) return sendError(reply, 400, "messages is required");

        const saved = await getAgentHistoryStore().putSessionMessages(
          historyOwnerId(workspace),
          workspaceId,
          sessionId,
          (body.messages as UIMessage[]).map((message) => message && withReplyUsage(message)),
          {
            etag: typeof body.etag === "string" ? body.etag : null,
            replace: body.replace === true,
          },
        );
        return reply.send(saved);
      } catch (error) {
        return fail(reply, error, "Failed to save agent session");
      }
    },
  );

  app.patch<{ Params: SessionParams }>(
    "/api/workspaces/:workspaceId/agent-sessions/:sessionId",
    async (request, reply) => {
      try {
        const { workspaceId, sessionId } = request.params;
        const auth = await requireUser(options, request, reply);
        if (!auth) return;
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;

        const body = objectBody(request);
        const name = typeof body.name === "string" ? body.name : undefined;
        const model = typeof body.model === "string" ? body.model : undefined;
        const agentMode = typeof body.agentMode === "string" ? body.agentMode : undefined;
        const draft = typeof body.draft === "string" ? body.draft : undefined;
        const store = getAgentHistoryStore();
        if (model === undefined && agentMode === undefined && draft === undefined && typeof store.updateSession !== "function") {
          const updated = await store.renameSession(
            historyOwnerId(workspace),
            workspaceId,
            sessionId,
            name ?? "",
          );
          return reply.send(updated);
        }
        const updated = await store.updateSession(
          historyOwnerId(workspace),
          workspaceId,
          sessionId,
          {
            ...(name !== undefined ? { name } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(agentMode !== undefined ? { agentMode } : {}),
            ...(draft !== undefined ? { draft } : {}),
          },
        );
        return reply.send(updated);
      } catch (error) {
        return fail(reply, error, "Failed to rename agent session");
      }
    },
  );

  app.delete<{ Params: SessionParams }>(
    "/api/workspaces/:workspaceId/agent-sessions/:sessionId",
    async (request, reply) => {
      try {
        const { workspaceId, sessionId } = request.params;
        const auth = await requireUser(options, request, reply);
        if (!auth) return;
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;

        const store = getAgentHistoryStore();
        const ownerUserId = historyOwnerId(workspace);
        // Release the sandbox only after this check. Otherwise a refused
        // delete (the last session) would already have destroyed the instance.
        assertHistoryId(sessionId, "session");
        const listed = await store.listSessions(ownerUserId, workspaceId);
        if (listed.sessions.length <= 1) {
          throw new AgentHistoryRequestError("Keep at least one session");
        }
        if (!listed.sessions.some((item) => item.id === sessionId)) {
          throw new AgentHistoryRequestError("Session not found");
        }

        if (options.closeProductSession) {
          const refusal = await options.closeProductSession({
            userId: auth.user.id,
            workspaceId,
            sessionId,
          });
          if (refusal) {
            return reply.code(refusal.status).send({ error: refusal.error, code: refusal.code });
          }
        }

        const updated = await store.deleteSession(ownerUserId, workspaceId, sessionId);
        return reply.send(updated);
      } catch (error) {
        return fail(reply, error, "Failed to delete agent session");
      }
    },
  );
};

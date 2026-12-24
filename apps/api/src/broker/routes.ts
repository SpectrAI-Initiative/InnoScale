import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { AuthContext } from "@/types/auth";
import type { ProductRouteOptions } from "../product/http";
import type { SandboxBroker } from "./broker";
import { SandboxCheckpointError, SandboxError, SandboxNotFoundError } from "./errors";
import type { AppDeps } from "../deps";
import { presentOverview } from "./host-state";

export interface SandboxRouteOptions extends ProductRouteOptions {
  broker: SandboxBroker;
  /** Session names for the host overview; ids are shown when absent. */
  sessionNames?: AppDeps["sessionNames"];
}

async function requireUser(
  options: SandboxRouteOptions,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthContext | null> {
  const auth = await options.authenticate(request);
  if (!auth) {
    await reply.code(401).send({ error: "Unauthorized", code: "unauthorized" });
    return null;
  }
  return auth;
}

function sendSandboxError(reply: FastifyReply, error: unknown) {
  if (error instanceof SandboxNotFoundError) {
    return reply.code(404).send({ error: error.message, code: error.code });
  }
  if (error instanceof SandboxCheckpointError) {
    return reply.code(409).send({ error: error.message, code: error.code });
  }
  if (error instanceof SandboxError) {
    return reply.code(error.httpStatus).send({ error: error.message, code: error.code });
  }
  return reply.code(500).send({ error: "Sandbox request failed", code: "sandbox_error" });
}

/**
 * User-facing sandbox control routes. Release triggers L1 COS sync via
 * Broker `onBeforeRelease` before the instance is destroyed.
 */
export const sandboxRoutesPlugin: FastifyPluginAsync<SandboxRouteOptions> = async (app, options) => {
  app.get("/api/sandbox/me", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      const records = await options.broker.listForUser(auth.user.id);
      return reply.send({
        sandboxes: records.map((record) => ({
          sandboxId: record.id,
          sessionId: record.sessionId,
          workspaceId: record.workspaceId,
          status: record.status,
          runtimePin: record.runtimePin,
          lastCheckpointId: record.lastCheckpointId,
          createdAt: record.createdAt,
          readyAt: record.readyAt,
        })),
      });
    } catch (error) {
      return sendSandboxError(reply, error);
    }
  });

  /**
   * The user's hosts as the product shows them: every live host with its
   * 启动中 / 运行中 / 待命中 / 已休眠 state, plus `activeCount / limit`.
   * The rail dots, the host capsule and the quota card all read this one view.
   */
  app.get("/api/sandbox/overview", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      const records = await options.broker.listForUser(auth.user.id);
      let names = new Map<string, string>();
      if (options.sessionNames && records.length > 0) {
        try {
          names = await options.sessionNames(auth, records.map((r) => ({ sessionId: r.sessionId, workspaceId: r.workspaceId })));
        } catch {
          names = new Map();
        }
      }
      const platform =
        typeof options.broker.platformCapacity === "function"
          ? await options.broker.platformCapacity()
          : undefined;
      return reply.send(presentOverview(records, options.broker.quotaLimit, names, platform));
    } catch (error) {
      return sendSandboxError(reply, error);
    }
  });

  /**
   * "休眠": checkpoint, sync COS, and stop the host while keeping it resumable.
   * It frees one active slot. Providers that cannot pause release instead.
   */
  app.post<{ Params: { sessionId: string } }>(
    "/api/sandbox/sessions/:sessionId/pause",
    async (request, reply) => {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = (request.body ?? {}) as { force?: unknown };
      const force = body.force === true;
      const target = {
        sessionId: request.params.sessionId,
        userId: auth.user.id,
        reason: "user" as const,
        ...(force ? { force: true } : {}),
      };
      try {
        const host = await options.broker.hostOf(target.sessionId);
        if (host && host.userId === auth.user.id && host.status === "busy") {
          // A running turn is never put to sleep behind the user's back; they stop or release it.
          return reply.code(409).send({ error: "The host is running a turn. Stop it or release the host.", code: "sandbox_busy" });
        }
        try {
          return reply.send(await options.broker.pause(target));
        } catch (error) {
          if (error instanceof SandboxError && error.code === "sandbox_pause_unsupported") {
            return reply.send(await options.broker.release(target));
          }
          throw error;
        }
      } catch (error) {
        return sendSandboxError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/sandbox/sessions/:sessionId/release",
    async (request, reply) => {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = (request.body ?? {}) as { force?: unknown };
      const force = body.force === true;
      try {
        const result = await options.broker.release({
          sessionId: request.params.sessionId,
          userId: auth.user.id,
          reason: "user",
          force,
        });
        return reply.send(result);
      } catch (error) {
        return sendSandboxError(reply, error);
      }
    },
  );
};

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { AuthContext } from "@/types/auth";
import type { ProductRouteOptions } from "../product/http";
import type { SandboxBroker } from "./broker";
import { SandboxCheckpointError, SandboxError, SandboxNotFoundError } from "./errors";

export interface SandboxRouteOptions extends ProductRouteOptions {
  broker: SandboxBroker;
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

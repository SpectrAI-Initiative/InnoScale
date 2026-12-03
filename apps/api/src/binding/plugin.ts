import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { GATEWAY } from "../contract";
import type { AppDeps } from "../deps";
import type { RuntimeSession, RuntimeState } from "../runtime-sessions";
import { mayAccessBinding } from "./access";

export const RUNTIME = "opencode";

/** The binding as the browser sees it. The directory and the owner stay server-side. */
export interface BindingView {
  productSessionId: string;
  workspaceId: string;
  state: RuntimeState;
  runtimePin: string;
  sandboxId: string;
  opencodeSessionIds: string[];
  gateway: typeof GATEWAY;
}

export function presentBinding(session: RuntimeSession): BindingView {
  return {
    productSessionId: session.productSessionId,
    workspaceId: session.workspaceId,
    state: session.state,
    runtimePin: session.runtimePin,
    sandboxId: session.sandboxId,
    opencodeSessionIds: session.opencodeSessionIds,
    gateway: GATEWAY,
  };
}

export interface BindingPluginOptions {
  authenticate: AppDeps["authenticate"];
  runtimeSessions: AppDeps["runtimeSessions"];
  resolveWorkspace: AppDeps["resolveWorkspace"];
  productSessionExists: AppDeps["productSessionExists"];
  /** Supplies the sandbox id and the runtime pin recorded on the binding. */
  runtime: AppDeps["runtime"];
}

const bindBody = z.object({
  workspaceId: z.string().min(1).max(191),
  productSessionId: z.string().min(1).max(191),
});

/**
 * Binds a product session to the runtime: the browser calls it before the
 * first Gateway request. It only records the mapping, with the workspace
 * folder the Gateway will pin the runtime to; the runtime is not contacted.
 */
export const bindingPlugin: FastifyPluginAsync<BindingPluginOptions> = async (app, options) => {
  app.post("/sessions", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (!auth) return reply.code(401).send({ error: "Unauthorized" });

    const parsed = bindBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "workspaceId and productSessionId are required" });
    }
    const { workspaceId, productSessionId } = parsed.data;

    // 404 for anything the caller may not use, so the existence stays private.
    const workspace = await options.resolveWorkspace(auth, workspaceId);
    if (!workspace) return reply.code(404).send({ error: "Workspace not found" });

    // Agent History is a network call of its own. What it answers when it
    // fails (a 403 from the storage reads as "you may not bind this") must not
    // become the browser's answer; the cause is logged and the route says that
    // the history is unavailable.
    let exists: boolean;
    try {
      exists = await options.productSessionExists({
        ownerUserId: workspace.ownerUserId,
        workspaceId,
        productSessionId,
      });
    } catch (error) {
      request.log.error({ err: error, workspaceId, productSessionId }, "agent history lookup failed");
      return reply.code(503).send({ error: "Agent history is unavailable" });
    }
    if (!exists) return reply.code(404).send({ error: "Agent session not found" });

    const existing = await options.runtimeSessions.findByProductSessionId(productSessionId);
    if (existing && existing.workspaceId !== workspaceId) {
      return reply.code(409).send({ error: "Agent session is already bound to another workspace" });
    }

    const session = await options.runtimeSessions.bind({
      productSessionId,
      workspaceId,
      ownerUserId: workspace.ownerUserId,
      runtime: RUNTIME,
      directory: workspace.directory,
      sandboxId: options.runtime.sandboxId,
      runtimePin: options.runtime.pin,
    });
    return reply.code(existing ? 200 : 201).send(presentBinding(session));
  });

  app.get("/sessions/:productSessionId", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (!auth) return reply.code(401).send({ error: "Unauthorized" });

    const { productSessionId } = request.params as { productSessionId: string };
    const session = await options.runtimeSessions.findByProductSessionId(productSessionId);
    if (!session || !mayAccessBinding(auth, session)) {
      return reply.code(404).send({ error: "Agent session binding not found" });
    }
    return reply.code(200).send(presentBinding(session));
  });
};

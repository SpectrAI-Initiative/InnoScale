import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthContext } from "@/types/auth";
import { APP_BASE_PATH, GATEWAY } from "../contract";
import type { AppDeps, SandboxPlacement, WorkspaceBinding } from "../deps";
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

/** The runtime switch and the addresses the frontend needs before it asks for a session. */
export interface RuntimeConfigView {
  agentRuntime: typeof RUNTIME;
  opencodeGatewayBaseUrl: string;
  opencodeAppBaseUrl: string;
  activePin: string;
}

export function presentRuntimeConfig(runtime: AppDeps["runtime"]): RuntimeConfigView {
  return {
    agentRuntime: RUNTIME,
    opencodeGatewayBaseUrl: GATEWAY.path,
    opencodeAppBaseUrl: APP_BASE_PATH,
    activePin: runtime.pin,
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
 * Why a product session may not run on the runtime for the caller. Each route
 * turns a reason into the status its caller expects: the binding route answers
 * 404 for everything the caller may not use, so existence stays private, while
 * the frontend's runtime route answers 403, because it reads a 404 as "the
 * control plane does not have this interface yet".
 */
export type BindingRefusal =
  /** No proven session. */
  | "unauthorized"
  /** The workspace is unknown, or not the caller's. */
  | "workspace"
  /** Agent History could not be read; that is not a decision about the session. */
  | "history-unavailable"
  /** The product session is not in the workspace's Agent History. */
  | "session-missing"
  /** The product session is already bound to another workspace. */
  | "bound-elsewhere";

export type BindingAccess =
  | { refusal: BindingRefusal }
  | {
      auth: AuthContext;
      /** The caller's workspace, with the folder and the owner a binding records. */
      workspace: WorkspaceBinding;
      /** The existing binding, when the product session already has one. */
      existing: RuntimeSession | null;
    };

export type BindingResult = { refusal: BindingRefusal } | { session: RuntimeSession; created: boolean };

/**
 * Whether `continue` should keep prior OpenCode session ids after the Broker
 * placed a (possibly new) sandbox. Resume reuses the same box; restore and
 * degraded-with-checkpoint still hold the previous OpenCode SQLite rows.
 * A blank `fresh`/`degraded` without a checkpoint must start a new OpenCode session.
 */
export function keepsOpenCodeSessionIds(
  placement?: Pick<SandboxPlacement, "runtimeStatus" | "checkpointId"> | null,
): boolean {
  const status = placement?.runtimeStatus;
  if (status === "restored" || status === "resumed") return true;
  if (status === "degraded" && placement?.checkpointId) return true;
  return false;
}

/**
 * Proves that the caller may run `productSessionId` of `workspaceId` on the
 * runtime. Nothing is recorded; the runtime is not contacted.
 */
export async function resolveAccess(
  options: BindingPluginOptions,
  request: FastifyRequest,
  auth: AuthContext,
  input: { workspaceId: string; productSessionId: string },
): Promise<BindingAccess> {
  // Anything the caller may not use is reported the same way, so its existence stays private.
  const workspace = await options.resolveWorkspace(auth, input.workspaceId);
  if (!workspace) return { refusal: "workspace" };

  // Agent History is a network call of its own. What it answers when it
  // fails (a 403 from the storage reads as "you may not bind this") must not
  // become the browser's answer; the cause is logged and the route says that
  // the history is unavailable.
  let exists: boolean;
  try {
    exists = await options.productSessionExists({ ownerUserId: workspace.ownerUserId, ...input });
  } catch (error) {
    request.log.error({ err: error, ...input }, "agent history lookup failed");
    return { refusal: "history-unavailable" };
  }
  if (!exists) return { refusal: "session-missing" };

  const existing = await options.runtimeSessions.findByProductSessionId(input.productSessionId);
  if (existing && existing.workspaceId !== input.workspaceId) return { refusal: "bound-elsewhere" };
  if (existing && !mayAccessBinding(auth, existing)) return { refusal: "workspace" };

  return { auth, workspace, existing };
}

/**
 * `resolveAccess`, then the mapping is recorded: the workspace folder the
 * Gateway pins the runtime to, and nothing else. Calling it again refreshes
 * the fields that come from the workspace and the configuration.
 */
export async function ensureBinding(
  options: BindingPluginOptions,
  request: FastifyRequest,
  auth: AuthContext,
  input: { workspaceId: string; productSessionId: string },
  placement?: SandboxPlacement,
): Promise<BindingResult> {
  const access = await resolveAccess(options, request, auth, input);
  if ("refusal" in access) return access;

  const session = await options.runtimeSessions.bind({
    ...input,
    ownerUserId: access.workspace.ownerUserId,
    runtime: RUNTIME,
    directory: placement?.directory ?? access.workspace.directory,
    sandboxId: placement?.sandboxId ?? options.runtime.sandboxId,
    runtimePin: placement?.runtimePin ?? options.runtime.pin,
  }, { keepSessionIds: keepsOpenCodeSessionIds(placement) });
  return { session, created: !access.existing };
}

const BINDING_ERRORS: Record<BindingRefusal, { status: number; body: object }> = {
  unauthorized: { status: 401, body: { error: "Unauthorized" } },
  workspace: { status: 404, body: { error: "Workspace not found" } },
  "history-unavailable": { status: 503, body: { error: "Agent history is unavailable" } },
  "session-missing": { status: 404, body: { error: "Agent session not found" } },
  "bound-elsewhere": { status: 409, body: { error: "Agent session is already bound to another workspace" } },
};

/** Sends the binding route's answer for a refusal. */
export function refuseBinding(reply: FastifyReply, refusal: BindingRefusal): FastifyReply {
  const error = BINDING_ERRORS[refusal];
  return reply.code(error.status).send(error.body);
}

/**
 * `/api/agent-runtime`: the runtime switch and addresses the frontend starts
 * from, and the binding of a product session to the runtime, which the browser
 * calls before the first Gateway request. The binding only records the mapping;
 * the runtime is not contacted.
 */
export const bindingPlugin: FastifyPluginAsync<BindingPluginOptions> = async (app, options) => {
  app.get("/config", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (!auth) return refuseBinding(reply, "unauthorized");
    return reply.code(200).send(presentRuntimeConfig(options.runtime));
  });

  app.post("/sessions", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (!auth) return refuseBinding(reply, "unauthorized");

    const parsed = bindBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "workspaceId and productSessionId are required" });
    }

    const result = await ensureBinding(options, request, auth, parsed.data);
    if ("refusal" in result) return refuseBinding(reply, result.refusal);
    return reply.code(result.created ? 201 : 200).send(presentBinding(result.session));
  });

  app.get("/sessions/:productSessionId", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (!auth) return refuseBinding(reply, "unauthorized");

    const { productSessionId } = request.params as { productSessionId: string };
    const session = await options.runtimeSessions.findByProductSessionId(productSessionId);
    if (!session || !mayAccessBinding(auth, session)) {
      return reply.code(404).send({ error: "Agent session binding not found" });
    }
    return reply.code(200).send(presentBinding(session));
  });
};

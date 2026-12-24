import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthContext } from "@/types/auth";
import { GATEWAY } from "../contract";
import type { AppDeps, RuntimeTarget, SandboxPlacement } from "../deps";
import { forcedDenyRules, withForcedRules } from "../gateway/policy";
import {
  ask,
  createdSessionId,
  isSuccess,
  ownHeaders,
  READ_LIMIT,
  readBody,
  targetFor,
} from "../gateway/upstream";
import type { RuntimeSession } from "../runtime-sessions";
import type { HostState } from "../broker/host-state";
import { mayAccessBinding } from "./access";
import {
  ensureBinding,
  keepsOpenCodeSessionIds,
  resolveAccess,
  type BindingPluginOptions,
  type BindingRefusal,
} from "./plugin";

/** The runtime switch and addresses the frontend starts from. */
export interface RuntimeRoutesOptions extends BindingPluginOptions {
  /** Billing eligibility, asked before a runtime is started. */
  checkEligibility?: AppDeps["checkEligibility"];
  /** Broker ensure, after Billing and before the mapping is written. */
  acquireSandbox?: AppDeps["acquireSandbox"];
  /** Per-sandbox runtime address. Absent means the static sidecar. */
  runtimeFor?: AppDeps["runtimeFor"];
  /** Checks whether a bound session still has a live/resumable sandbox. */
  isSandboxUsable?: AppDeps["isSandboxUsable"];
  /** Product-facing host state, added to every runtime answer when present. */
  describeHost?: AppDeps["describeHost"];
}

/** The session's host as the user sees it. Absent without a broker. */
export interface RuntimeHostView {
  state: HostState;
  lastActiveAt: string | null;
}

/**
 * What the frontend shows for one product session. `cold` until a runtime
 * session exists under it; `starting` and `restoring` arrive with the Broker.
 */
export interface RuntimeInfoView {
  productSessionId: string;
  /** The first OpenCode session created under the product session. */
  opencodeSessionId: string | null;
  runtimePin: string;
  gatewayBaseUrl: string;
  state: "ready" | "cold";
  progress: null;
  error: null;
  billing: null;
  /**
   * What the user's host for this conversation is doing (启动中 / 运行中 /
   * 待命中 / 已休眠 / none). A `cold` answer with `host.state === "sleeping"`
   * means "history is readable; sending a message wakes it".
   */
  host?: RuntimeHostView;
}

export function presentRuntimeInfo(
  session: RuntimeSession | null,
  input: { productSessionId: string; runtimePin: string; host?: RuntimeHostView },
): RuntimeInfoView {
  return {
    productSessionId: input.productSessionId,
    opencodeSessionId: session?.opencodeSessionIds[0] ?? null,
    runtimePin: session?.runtimePin ?? input.runtimePin,
    gatewayBaseUrl: GATEWAY.path,
    state: session && session.opencodeSessionIds.length > 0 ? "ready" : "cold",
    progress: null,
    error: null,
    billing: null,
    ...(input.host ? { host: input.host } : {}),
  };
}

type Answer = { status: number; body: Record<string, unknown> };

const UNAUTHORIZED: Answer = { status: 401, body: { error: "Unauthorized" } };
// One answer for everything the caller may not use, so existence stays private.
// The frontend reads a 404 here as "the control plane has no such interface".
const FORBIDDEN: Answer = {
  status: 403,
  body: { error: "Session or workspace is not available to this account", code: "forbidden" },
};
const HISTORY_UNAVAILABLE: Answer = {
  status: 503,
  body: { error: "Agent history is unavailable", code: "failed" },
};
const RUNTIME_UNAVAILABLE: Answer = {
  status: 503,
  body: { error: "Agent runtime is unavailable", code: "failed" },
};

const REFUSALS: Record<BindingRefusal, Answer> = {
  unauthorized: UNAUTHORIZED,
  workspace: FORBIDDEN,
  "history-unavailable": HISTORY_UNAVAILABLE,
  "session-missing": FORBIDDEN,
  "bound-elsewhere": FORBIDDEN,
};

function send(reply: FastifyReply, answer: Answer): FastifyReply {
  return reply.code(answer.status).send(answer.body);
}

/** The runtime answered, but not with the session that was asked for. */
class RuntimeSessionNotCreated extends Error {}

/**
 * Asks the runtime for a session under `binding`, in the binding's directory
 * and with the rules the Gateway forces on every session, and returns its id.
 * The runtime not being reachable is `RuntimeUnreachable`.
 */
async function createRuntimeSession(
  runtime: RuntimeTarget,
  binding: RuntimeSession,
  log: FastifyRequest["log"],
): Promise<string> {
  const body = Buffer.from(
    JSON.stringify({
      location: { directory: binding.directory },
      permissions: withForcedRules([], forcedDenyRules(runtime.forceDeny)),
    }),
  );
  // AGS's data plane refuses a request with a body and no Content-Type
  // (400 DATA_PLANE_INVALID_REQUEST) before it reaches OpenCode.
  const headers = { ...ownHeaders(runtime, binding.directory), "content-type": "application/json" };
  const response = await ask(targetFor(runtime, "/api/session", binding.directory), "POST", headers, body);
  const payload = await readBody(response, READ_LIMIT);
  const status = response.statusCode ?? 502;
  const sessionId = payload === null ? null : createdSessionId(payload);
  if (!isSuccess(status) || !sessionId) {
    log.error(
      { status, productSessionId: binding.productSessionId, answer: payload === null ? null : payload.toString("utf8").slice(0, 300) },
      "runtime did not create a session",
    );
    throw new RuntimeSessionNotCreated();
  }
  return sessionId;
}

const intentBody = z.object({ intent: z.enum(["open", "continue"]) });

/**
 * `/api/workspaces/:workspaceId/agent-sessions/:sessionId/runtime`: what the
 * frontend asks before it mounts the official App.
 *
 * - `GET` and `POST { intent: "open" }` only look: a session that is not
 *   running yet is `cold`, and nothing is started for it.
 * - `POST { intent: "continue" }` binds the product session and, when it has
 *   no runtime session yet, asks the runtime for the first one. Starting is
 *   the user's explicit request, never a side effect of opening a session.
 */
export const runtimeRoutesPlugin: FastifyPluginAsync<RuntimeRoutesOptions> = async (app, options) => {
  // One start per binding at a time, so a double click does not create two runtime sessions.
  const starting = new Map<string, Promise<RuntimeSession>>();

  async function start(binding: RuntimeSession, log: FastifyRequest["log"]): Promise<RuntimeSession> {
    if (binding.opencodeSessionIds.length > 0) return binding;
    let pending = starting.get(binding.id);
    if (!pending) {
      pending = (async () => {
        const runtime = options.runtimeFor ? await options.runtimeFor(binding) : options.runtime;
        const sessionId = await createRuntimeSession(runtime, binding, log);
        return options.runtimeSessions.updateSessionIds(binding.id, (ids) =>
          ids.includes(sessionId) ? ids : [...ids, sessionId],
        );
      })().finally(() => starting.delete(binding.id));
      starting.set(binding.id, pending);
    }
    return pending;
  }

  /** The binding when it is the caller's and belongs to this workspace, else null. */
  async function bound(auth: AuthContext, workspaceId: string, productSessionId: string) {
    const binding = await options.runtimeSessions.findByProductSessionId(productSessionId);
    return binding && binding.workspaceId === workspaceId && mayAccessBinding(auth, binding) ? binding : null;
  }

  /** Host state for the answer. A failed lookup never fails the answer. */
  async function hostOf(productSessionId: string): Promise<RuntimeHostView | undefined> {
    if (!options.describeHost) return undefined;
    try {
      const host = await options.describeHost(productSessionId);
      return host ?? { state: "none", lastActiveAt: null };
    } catch {
      return undefined;
    }
  }

  async function look(
    request: FastifyRequest,
    reply: FastifyReply,
    input: { workspaceId: string; productSessionId: string },
    verifyAlive = false,
  ) {
    const auth = await options.authenticate(request);
    if (!auth) return send(reply, UNAUTHORIZED);

    async function presentLive(session: RuntimeSession | null): Promise<RuntimeInfoView> {
      if (session && session.opencodeSessionIds.length > 0 && options.isSandboxUsable) {
        const usable = await options.isSandboxUsable({
          productSessionId: input.productSessionId,
          verifyAlive,
        });
        if (!usable) {
          return presentRuntimeInfo(null, { ...input, runtimePin: options.runtime.pin, host: await hostOf(input.productSessionId) });
        }
      }
      return presentRuntimeInfo(session, { ...input, runtimePin: options.runtime.pin, host: await hostOf(input.productSessionId) });
    }

    // The frontend polls GET every few seconds (DB state check), while open
    // probes container liveness when requested so dead sandboxes become cold.
    const binding = await bound(auth, input.workspaceId, input.productSessionId);
    if (binding) return reply.code(200).send(await presentLive(binding));

    const access = await resolveAccess(options, request, auth, input);
    if ("refusal" in access) return send(reply, REFUSALS[access.refusal]);
    return reply.code(200).send(await presentLive(access.existing));
  }

  const route = "/api/workspaces/:workspaceId/agent-sessions/:sessionId/runtime";
  const inputOf = (request: FastifyRequest) =>
    request.params as { workspaceId: string; sessionId: string };

  app.get(route, async (request, reply) => {
    const { workspaceId, sessionId } = inputOf(request);
    return look(request, reply, { workspaceId, productSessionId: sessionId }, false);
  });

  app.post(route, async (request, reply) => {
    const parsed = intentBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Body must be { "intent": "open" | "continue" }' });
    }
    const { workspaceId, sessionId: productSessionId } = inputOf(request);
    const input = { workspaceId, productSessionId };
    if (parsed.data.intent === "open") return look(request, reply, input, true);

    const auth = await options.authenticate(request);
    if (!auth) return send(reply, UNAUTHORIZED);

    // Billing's decision comes before a sandbox is created.
    const refusal = await options.checkEligibility?.({ auth, ...input });
    if (refusal) return reply.code(refusal.status).send(refusal.body);

    const access = await resolveAccess(options, request, auth, input);
    if ("refusal" in access) return send(reply, REFUSALS[access.refusal]);

    const previousSandboxId = access.existing?.sandboxId ?? null;
    let placement: SandboxPlacement | undefined;
    if (options.acquireSandbox) {
      const acquired = await options.acquireSandbox({ auth, ...input, directory: access.workspace.directory });
      if ("refusal" in acquired) return reply.code(acquired.refusal.status).send(acquired.refusal.body);
      placement = acquired;
    }

    const result = await ensureBinding(options, request, auth, input, placement);
    if ("refusal" in result) return send(reply, REFUSALS[result.refusal]);

    let bindingSession = result.session;
    // A dead sandbox replaced without L2 checkpoint restore no longer owns its old OpenCode SQLite rows.
    // Restored / resumed / degraded-with-checkpoint still carry those rows — keep the ids.
    if (
      placement &&
      previousSandboxId &&
      previousSandboxId !== placement.sandboxId &&
      !keepsOpenCodeSessionIds(placement) &&
      bindingSession.opencodeSessionIds.length > 0
    ) {
      bindingSession = await options.runtimeSessions.updateSessionIds(bindingSession.id, () => []);
    }

    try {
      const session = await start(bindingSession, request.log);
      return reply
        .code(200)
        .send(presentRuntimeInfo(session, { ...input, runtimePin: options.runtime.pin, host: await hostOf(productSessionId) }));
    } catch (error) {
      request.log.error({ err: error, ...input }, "runtime session could not be started");
      return send(reply, RUNTIME_UNAVAILABLE);
    }
  });
};

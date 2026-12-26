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
  jsonObject,
  ownHeaders,
  READ_LIMIT,
  readBody,
  targetFor,
} from "../gateway/upstream";
import { createRuntimeRestoreStore, type RuntimeRestoreStore } from "../history/l1-context";
import type { RuntimeSession } from "../runtime-sessions";
import type { HostState } from "../broker/host-state";
import { mayAccessBinding } from "./access";
import {
  ensureBinding,
  resolveAccess,
  type BindingPluginOptions,
  type BindingRefusal,
} from "./plugin";
import { createSessionLauncher, type SessionLaunchResult, type SessionLauncher } from "./session-launcher";
import { waitForWebSearch } from "./search-ready";

/**
 * Put the previous OpenCode session, with its COS transcript, into a sandbox
 * that does not already have that database. The id stays the one the product
 * session was using, so the next prompt continues it.
 */
function messageForImport(item: unknown): unknown {
  if (item !== null && typeof item === "object" && !Array.isArray(item)) {
    const { opencodeSessionId: _tag, ...rest } = item as Record<string, unknown>;
    return rest;
  }
  return item;
}

/** How many times the transcript is sent before the session counts as not restored. */
const IMPORT_ATTEMPTS = 2;

/**
 * Whether the runtime holds the imported session, and with how many messages.
 * Null when the count cannot be read; that is not evidence against the import.
 * `/message` is the route the chat itself reads a session's history with, and
 * it refuses a `limit` above 200, so a long transcript counts as 200.
 */
async function restoredMessageCount(
  runtime: RuntimeTarget,
  binding: RuntimeSession,
  sessionId: string,
  expected: number,
): Promise<number | null> {
  const response = await ask(
    targetFor(
      runtime,
      `/api/session/${encodeURIComponent(sessionId)}/message`,
      binding.directory,
      `order=asc&limit=${Math.min(expected, 200)}`,
    ),
    "GET",
    ownHeaders(runtime, binding.directory),
  );
  const payload = await readBody(response, READ_LIMIT);
  if (!isSuccess(response.statusCode ?? 502) || payload === null) return null;
  const listed = jsonObject(payload)?.data;
  return Array.isArray(listed) ? listed.length : null;
}

/**
 * Put the previous OpenCode session, with its COS transcript, into a sandbox
 * that does not already have that database. The id stays the one the product
 * session was using, so the next prompt continues it.
 *
 * False when the runtime did not end up holding the session with its
 * messages. The caller then reports it instead of starting an empty session.
 */
async function importOpenCodeSession(
  runtime: RuntimeTarget,
  binding: RuntimeSession,
  sessionId: string,
  messages: unknown[],
  log: FastifyRequest["log"],
): Promise<boolean> {
  const headers = ownHeaders(runtime, binding.directory);
  // OpenCode import requires the directory's projectID. A blank session in this
  // sandbox is the only place that id exists before the old transcript is put back.
  const created = await ask(
    targetFor(runtime, "/api/session", binding.directory),
    "POST",
    { ...headers, "content-type": "application/json" },
    Buffer.from(JSON.stringify({
      location: { directory: binding.directory },
      permissions: withForcedRules([], forcedDenyRules(runtime.forceDeny)),
    })),
  );
  const createdBody = await readBody(created, READ_LIMIT);
  const probeId = createdBody === null ? null : createdSessionId(createdBody);
  // The blank session only lent its project id; it must not stay in the user's list.
  const forgetProbe = async (): Promise<void> => {
    if (!probeId) return;
    await ask(targetFor(runtime, `/api/session/${encodeURIComponent(probeId)}`, binding.directory), "DELETE", headers)
      .then((response) => readBody(response, READ_LIMIT))
      .catch(() => undefined);
  };
  const projectID = (jsonObject(createdBody ?? undefined)?.data as { projectID?: unknown } | undefined)?.projectID;
  if (!isSuccess(created.statusCode ?? 502) || typeof projectID !== "string" || !projectID) {
    log.error(
      { status: created.statusCode, productSessionId: binding.productSessionId },
      "runtime did not report a project id for session import",
    );
    await forgetProbe();
    return false;
  }
  const now = Date.now();
  const body = Buffer.from(
    JSON.stringify({
      location: { directory: binding.directory },
      info: {
        id: sessionId,
        projectID,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now, updated: now },
        title: "继续对话",
        permissions: withForcedRules([], forcedDenyRules(runtime.forceDeny)),
        location: { directory: binding.directory },
      },
      messages: messages.map(messageForImport),
    }),
  );
  try {
    for (let attempt = 1; attempt <= IMPORT_ATTEMPTS; attempt++) {
      const response = await ask(
        targetFor(runtime, "/api/experimental/session/import", binding.directory),
        "POST",
        { ...headers, "content-type": "application/json" },
        body,
      );
      const payload = await readBody(response, READ_LIMIT);
      const status = response.statusCode ?? 502;
      const imported = payload === null ? null : createdSessionId(payload);
      const count = imported === sessionId ? await restoredMessageCount(runtime, binding, sessionId, messages.length) : null;
      if (count === null && imported === sessionId) {
        // The runtime took the session under its own id. Not being able to
        // count its messages says nothing about the import, which must not be
        // undone (nor the conversation locked out) for a failed read.
        log.warn(
          { productSessionId: binding.productSessionId, opencodeSessionId: sessionId, messagesInTranscript: messages.length },
          "the imported session's messages could not be counted",
        );
        return true;
      }
      if (count !== null && count > 0) {
        if (count < messages.length) {
          log.warn(
            { productSessionId: binding.productSessionId, opencodeSessionId: sessionId, expected: messages.length, restored: count },
            "the previous session was restored with fewer messages than its transcript",
          );
        }
        return true;
      }
      log.warn(
        {
          attempt,
          status,
          productSessionId: binding.productSessionId,
          opencodeSessionId: sessionId,
          messagesInRuntime: count,
          answer: payload === null ? null : payload.toString("utf8").slice(0, 300),
        },
        "runtime did not restore the previous session from its transcript",
      );
    }
    return false;
  } finally {
    await forgetProbe();
  }
}

/** The runtime did not take the previous conversation back. */
class SessionImportFailed extends Error {
  constructor(
    readonly opencodeSessionId: string,
    readonly messages: number,
  ) {
    super("The previous conversation could not be restored into the sandbox");
  }
}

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
  /** COS copy of the OpenCode transcript, used to continue the same session. */
  loadOpenCodeTranscript?: AppDeps["loadOpenCodeTranscript"];
  /** Why the session's live sandbox runs without the state of its last checkpoint. */
  sandboxRestoreNotice?: AppDeps["sandboxRestoreNotice"];
  /** Product-facing host state, added to every runtime answer when present. */
  describeHost?: AppDeps["describeHost"];
  /** Shared launcher so interactive continue & queue dispatch serialize OpenCode session creation. */
  sessionLauncher?: SessionLauncher;
  /** Shared L1->L2 restore metadata store across interactive and queue-dispatched boots. */
  restoreNotes?: RuntimeRestoreStore;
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
  /** The sandbox lost the state of its last checkpoint (what was not restored); null otherwise. */
  restoreNotice: string | null;
  billing: null;
  /**
   * What the user's host for this conversation is doing (启动中 / 运行中 /
   * 待命中 / 已休眠 / none). A `cold` answer with `host.state === "sleeping"`
   * means "history is readable; sending a message wakes it".
   */
  host?: RuntimeHostView;
  runtimeStatus?: "restored" | "rebuilt";
  contextBridged?: boolean;
  restoreNotes?: string[];
}

export function presentRuntimeInfo(
  session: RuntimeSession | null,
  input: {
    productSessionId: string;
    runtimePin: string;
    host?: RuntimeHostView;
    runtimeStatus?: "restored" | "rebuilt";
    contextBridged?: boolean;
    restoreNotes?: string[];
    /** Why this session's live sandbox runs without its last checkpoint. */
    restoreNotice?: string | null;
  },
): RuntimeInfoView {
  return {
    productSessionId: input.productSessionId,
    opencodeSessionId: session?.opencodeSessionIds[0] ?? null,
    runtimePin: session?.runtimePin ?? input.runtimePin,
    gatewayBaseUrl: GATEWAY.path,
    state: session && session.opencodeSessionIds.length > 0 ? "ready" : "cold",
    progress: null,
    error: null,
    restoreNotice: input.restoreNotice ?? null,
    billing: null,
    ...(input.host ? { host: input.host } : {}),
    ...(input.runtimeStatus ? { runtimeStatus: input.runtimeStatus } : {}),
    ...(input.contextBridged ? { contextBridged: true } : {}),
    ...(input.restoreNotes?.length ? { restoreNotes: input.restoreNotes } : {}),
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
const SESSION_IMPORT_FAILED: Answer = {
  status: 503,
  body: { error: "The previous conversation could not be restored into the sandbox", code: "session_import_failed" },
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
  const restoreNotes = options.restoreNotes ?? createRuntimeRestoreStore();
  /** One import at a time per binding, like the launcher's own guard: two
   *  `continue` requests arriving together must not replay the transcript twice. */
  const restoring = new Map<string, Promise<SessionLaunchResult>>();
  const launcher =
    options.sessionLauncher ??
    createSessionLauncher({
      runtime: options.runtime,
      runtimeFor: options.runtimeFor,
      runtimeSessions: options.runtimeSessions,
      restoreNotes,
    });

  /**
   * Puts the COS transcript back under its own session id, so the model keeps
   * the exact conversation. The launcher's L1 bridge only injects a summary
   * into a fresh id, so this is tried first and that bridge is the fallback.
   */
  async function restoreFromTranscript(
    binding: RuntimeSession,
    transcript: { sessionId: string; messages: unknown[] },
    productSessionId: string,
    log: FastifyRequest["log"],
  ): Promise<SessionLaunchResult> {
    const inFlight = restoring.get(binding.id);
    if (inFlight) return inFlight;
    const pending = importOnce().finally(() => restoring.delete(binding.id));
    restoring.set(binding.id, pending);
    return pending;

    async function importOnce(): Promise<SessionLaunchResult> {
    const runtime = options.runtimeFor ? await options.runtimeFor(binding) : options.runtime;
    if (!(await importOpenCodeSession(runtime, binding, transcript.sessionId, transcript.messages, log))) {
      throw new SessionImportFailed(transcript.sessionId, transcript.messages.length);
    }
    await waitForWebSearch(runtime, binding.directory, log);
    const session = await options.runtimeSessions.updateSessionIds(binding.id, (ids) =>
      ids.includes(transcript.sessionId) ? ids : [transcript.sessionId, ...ids],
    );
    // Recorded here so the launcher's own note, which would claim the weaker
    // "rebuilt" bridge, is not written over this one.
    restoreNotes.set(productSessionId, {
      opencodeSessionId: transcript.sessionId,
      runtimeStatus: "restored",
      contextBridged: true,
      restoreNotes: ["transcript_restored"],
      recordedAt: Date.now(),
    });
    return { session, createdNew: true, contextBridged: true };
    }
  }
  function restoreFieldsFor(productSessionId: string, session: RuntimeSession | null) {
    const opencodeId = session?.opencodeSessionIds[0];
    if (!opencodeId) return {};
    const note = restoreNotes.get(productSessionId, opencodeId);
    if (!note) return {};
    return {
      runtimeStatus: note.runtimeStatus,
      ...(note.contextBridged ? { contextBridged: true } : {}),
      ...(note.restoreNotes.length > 0 ? { restoreNotes: note.restoreNotes } : {}),
    };
  }

  async function start(binding: RuntimeSession, log: FastifyRequest["log"]) {
    return launcher.ensureOpenCodeSession(binding, log);
  }

  /** The binding when it is the caller's and belongs to this workspace, else null. */
  async function bound(auth: AuthContext, workspaceId: string, productSessionId: string) {
    const binding = await options.runtimeSessions.findByProductSessionId(productSessionId);
    return binding && binding.workspaceId === workspaceId && mayAccessBinding(auth, binding) ? binding : null;
  }

  /** Only a session the user can continue in has a sandbox whose lost state is worth telling them about. */
  async function restoreNoticeOf(request: FastifyRequest, session: RuntimeSession | null): Promise<string | null> {
    if (!session || session.opencodeSessionIds.length === 0 || !options.sandboxRestoreNotice) return null;
    try {
      return await options.sandboxRestoreNotice(session.productSessionId);
    } catch (error) {
      request.log.warn({ err: error, productSessionId: session.productSessionId }, "the sandbox's restore state could not be read");
      return null;
    }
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
          return presentRuntimeInfo(null, { ...input, runtimePin: options.runtime.pin, host: await hostOf(input.productSessionId), restoreNotice: null });
        }
      }
      return presentRuntimeInfo(session, {
        ...input,
        runtimePin: options.runtime.pin,
        restoreNotice: await restoreNoticeOf(request, session),
        host: await hostOf(input.productSessionId),
        ...restoreFieldsFor(input.productSessionId, session),
      });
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

    let placement: SandboxPlacement | undefined;
    if (options.acquireSandbox) {
      const acquired = await options.acquireSandbox({ auth, ...input, directory: access.workspace.directory });
      if ("refusal" in acquired) return reply.code(acquired.refusal.status).send(acquired.refusal.body);
      placement = acquired;
    }

    const result = await ensureBinding(options, request, auth, input, placement);
    if ("refusal" in result) return send(reply, REFUSALS[result.refusal]);

    const bindingSession = result.session;
    // A sandbox that did not get the session's previous runtime state back
    // has none of its OpenCode rows. The COS transcript can recreate that same
    // session under the same id, so the model keeps its context. This is asked
    // on every `continue` while the binding names no session, so a failed
    // restore is retried on the next one instead of being replaced by an
    // empty conversation.
    const transcript =
      placement && bindingSession.opencodeSessionIds.length === 0
        ? ((await options.loadOpenCodeTranscript?.({
            ownerUserId: result.session.ownerUserId,
            workspaceId: input.workspaceId,
            productSessionId: input.productSessionId,
          })) ?? null)
        : null;

    try {
      const { session, createdNew, contextBridged } =
        transcript && transcript.messages.length > 0
          ? await restoreFromTranscript(bindingSession, transcript, productSessionId, request.log)
          : await start(bindingSession, request.log);
      const opencodeId = session.opencodeSessionIds[0];
      if (createdNew && contextBridged && opencodeId && !restoreNotes.get(productSessionId, opencodeId)) {
        restoreNotes.set(productSessionId, {
          opencodeSessionId: opencodeId,
          runtimeStatus: "rebuilt",
          contextBridged: true,
          restoreNotes: ["l1_history_bridged"],
          recordedAt: Date.now(),
        });
      }
      return reply.code(200).send(
        presentRuntimeInfo(session, {
          ...input,
          runtimePin: options.runtime.pin,
          restoreNotice: await restoreNoticeOf(request, session),
          host: await hostOf(productSessionId),
          ...restoreFieldsFor(productSessionId, session),
        }),
      );
    } catch (error) {
      if (error instanceof SessionImportFailed) {
        request.log.error(
          { productSessionId: input.productSessionId, opencodeSessionId: error.opencodeSessionId, messages: error.messages },
          "the previous conversation was not restored into the sandbox",
        );
        return send(reply, SESSION_IMPORT_FAILED);
      }
      request.log.error({ err: error, ...input }, "runtime session could not be started");
      return send(reply, RUNTIME_UNAVAILABLE);
    }
  });
};

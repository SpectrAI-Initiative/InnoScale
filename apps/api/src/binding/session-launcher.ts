import type { FastifyBaseLogger } from "fastify";
import type { AgentSessionRecord } from "@/lib/storage/agent-history";
import type { AppDeps, RuntimeTarget } from "../deps";
import type { RuntimeRestoreStore } from "../history/l1-context";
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
import type { RuntimeSession, RuntimeSessionStore } from "../runtime-sessions";
import { waitForWebSearch } from "./search-ready";

/** The runtime answered, but not with the session that was asked for. */
export class RuntimeSessionNotCreated extends Error {}

export interface SessionLauncherLogger {
  error(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

export interface SessionLaunchResult {
  session: RuntimeSession;
  createdNew: boolean;
  contextBridged: boolean;
}

export interface SessionLauncherDeps {
  runtime: RuntimeTarget;
  runtimeFor?: AppDeps["runtimeFor"];
  runtimeSessions: Pick<RuntimeSessionStore, "findByProductSessionId" | "updateSessionIds">;
  loadHistoryRecord?: (input: {
    ownerUserId: string;
    workspaceId: string;
    productSessionId: string;
  }) => Promise<Pick<AgentSessionRecord, "session" | "messages" | "opencode"> | null>;
  injectContext?: (input: {
    runtime: RuntimeTarget;
    directory: string;
    opencodeSessionId: string;
    record: Pick<AgentSessionRecord, "session" | "messages" | "opencode">;
    log: FastifyBaseLogger | SessionLauncherLogger;
  }) => Promise<boolean>;
  restoreNotes?: RuntimeRestoreStore;
}

/**
 * Asks the runtime for a session under `binding`, in the binding's directory
 * and with the rules the Gateway forces on every session, and returns its id.
 * The runtime not being reachable is `RuntimeUnreachable`.
 */
export async function createRuntimeSession(
  runtime: RuntimeTarget,
  binding: RuntimeSession,
  log: FastifyBaseLogger | SessionLauncherLogger,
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
      {
        status,
        productSessionId: binding.productSessionId,
        answer: payload === null ? null : payload.toString("utf8").slice(0, 300),
      },
      "runtime did not create a session",
    );
    throw new RuntimeSessionNotCreated();
  }
  await waitForWebSearch(runtime, binding.directory, log);
  return sessionId;
}

export interface SessionLauncher {
  ensureOpenCodeSession(
    binding: RuntimeSession,
    log: FastifyBaseLogger | SessionLauncherLogger,
  ): Promise<SessionLaunchResult>;
}

/**
 * Shared OpenCode session starter & concurrency deduplicator used by both
 * interactive `/runtime` continuation and background queue dispatch so racing
 * calls never create two upstream OpenCode sessions for one product session.
 */
export function createSessionLauncher(deps: SessionLauncherDeps): SessionLauncher {
  const starting = new Map<string, Promise<SessionLaunchResult>>();

  return {
    async ensureOpenCodeSession(binding, log) {
      if (binding.opencodeSessionIds.length > 0) {
        return { session: binding, createdNew: false, contextBridged: false };
      }
      let pending = starting.get(binding.id);
      if (!pending) {
        pending = (async (): Promise<SessionLaunchResult> => {
          const freshBinding = await deps.runtimeSessions.findByProductSessionId(binding.productSessionId);
          if (freshBinding && freshBinding.id === binding.id && freshBinding.opencodeSessionIds.length > 0) {
            return { session: freshBinding, createdNew: false, contextBridged: false };
          }
          const runtime = deps.runtimeFor ? await deps.runtimeFor(binding) : deps.runtime;
          const sessionId = await createRuntimeSession(runtime, binding, log);
          let contextBridged = false;
          if (deps.loadHistoryRecord && deps.injectContext) {
            try {
              const historyRecord = await deps.loadHistoryRecord({
                ownerUserId: binding.ownerUserId,
                workspaceId: binding.workspaceId,
                productSessionId: binding.productSessionId,
              });
              if (historyRecord) {
                contextBridged = await deps.injectContext({
                  runtime,
                  directory: binding.directory,
                  opencodeSessionId: sessionId,
                  record: historyRecord,
                  log,
                });
              }
            } catch (error) {
              log.warn({ err: error, productSessionId: binding.productSessionId }, "L1 context bridge failed");
            }
          }
          const updated = await deps.runtimeSessions.updateSessionIds(binding.id, (ids) =>
            ids.includes(sessionId) ? ids : [...ids, sessionId],
          );
          if (contextBridged && deps.restoreNotes) {
            deps.restoreNotes.set(binding.productSessionId, {
              opencodeSessionId: sessionId,
              runtimeStatus: "rebuilt",
              contextBridged: true,
              restoreNotes: ["l1_history_bridged"],
              recordedAt: Date.now(),
            });
          }
          return { session: updated, createdNew: true, contextBridged };
        })().finally(() => starting.delete(binding.id));
        starting.set(binding.id, pending);
      }
      return pending;
    },
  };
}

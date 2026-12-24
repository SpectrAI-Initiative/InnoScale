import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { billingAdminRoutesPlugin } from "./billing/admin-routes";
import { bindingPlugin } from "./binding/plugin";
import { runtimeRoutesPlugin } from "./binding/runtime-routes";
import { sandboxRoutesPlugin } from "./broker/routes";
import type { Config } from "./config";
import type { AppDeps } from "./deps";
import { gatewayPlugin } from "./gateway/plugin";
import { closeProductSession } from "./product/close-session";
import { productPlugin } from "./product/plugin";
import { publicHttpError } from "./public-error";
import { parseModelMap, relayPlugin } from "./relay/plugin";

export interface AppOptions {
  config: Config;
  /** Tests inject a fixed configuration; log to stdout by default. */
  logger?: boolean;
  /** The binding routes and the Gateway need them. Without deps the control plane only relays models. */
  deps?: AppDeps;
  /**
   * Register the product routes (auth, workspaces, sessions, …). Default true.
   * The smoke entry turns it off: it serves in-memory stand-ins for the few
   * product routes the frontend needs (src/smoke/pages.ts).
   */
  withProduct?: boolean;
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { config, deps } = options;
  const app = Fastify({
    logger: options.logger === false ? false : { level: config.LOG_LEVEL },
    bodyLimit: 32 * 1024 * 1024,
  });

  app.get("/health", async () => ({ ok: true }));

  await app.register(relayPlugin, {
    prefix: "/relay/v1",
    relayKey: config.RELAY_KEY ?? "",
    upstreamBaseUrl: config.RELAY_UPSTREAM_BASE_URL ?? "https://tokenhub.tencentmaas.com/v1",
    upstreamApiKey: config.RELAY_UPSTREAM_API_KEY ?? "",
    modelMap: parseModelMap(config.RELAY_MODEL_MAP),
    verifyToken: deps?.verifyRelayToken,
    firstByteTimeoutMs: config.RELAY_FIRST_BYTE_TIMEOUT_MS,
    maxRetries: config.RELAY_MAX_RETRIES,
  });

  if (deps) {
    const sessionRoutes = {
      authenticate: deps.authenticate,
      runtimeSessions: deps.runtimeSessions,
      resolveWorkspace: deps.resolveWorkspace,
      productSessionExists: deps.productSessionExists,
      runtime: deps.runtime,
    };
    await app.register(bindingPlugin, { prefix: "/api/agent-runtime", ...sessionRoutes });
    // No prefix: the frontend's paths sit beside the Next app's workspace routes.
    await app.register(runtimeRoutesPlugin, {
      ...sessionRoutes,
      checkEligibility: deps.checkEligibility,
      acquireSandbox: deps.acquireSandbox,
      runtimeFor: deps.runtimeFor,
      isSandboxUsable: deps.isSandboxUsable,
      isSandboxDegraded: deps.isSandboxDegraded,
    });
    await app.register(gatewayPlugin, {
      prefix: "/api/opencode",
      authenticate: deps.authenticate,
      runtimeSessions: deps.runtimeSessions,
      runtime: deps.runtime,
      runtimeFor: deps.runtimeFor,
      onRuntimeUnreachable: deps.onRuntimeUnreachable,
      onTurnStart: deps.onTurnStart,
      onTurnHeartbeat: deps.onTurnHeartbeat,
      onTurnEnd: deps.onTurnEnd,
    });
    if (options.withProduct !== false) await app.register(productPlugin, {
      authenticate: deps.authenticate,
      closeProductSession: (input) =>
        closeProductSession({
          userId: input.userId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          broker: deps.sandboxBroker ?? null,
          runtimeSessions: deps.runtimeSessions,
        }),
      closeWorkspace: async (input) => {
        if (deps.sandboxBroker) {
          await deps.sandboxBroker.releaseAllForWorkspace(
            input.workspaceId,
            "session_closed",
            "workspace deleted",
          );
        }
        await deps.runtimeSessions.deleteByWorkspaceId(input.workspaceId);
        try {
          const { getAgentHistoryStore } = await import("@/lib/storage/agent-history");
          const removed = await getAgentHistoryStore().deleteWorkspaceHistory(input.ownerUserId, input.workspaceId);
          for (const sessionId of removed.deletedSessionIds) {
            await deps.sandboxBroker?.purgeSessionSnapshot?.({
              userId: input.userId,
              workspaceId: input.workspaceId,
              sessionId,
            });
          }
        } catch (error) {
          if (!(error instanceof Error && error.message.includes("COS_BUCKET"))) {
            throw error;
          }
        }
      },
    });
    if (options.withProduct !== false) {
      const ledger = await import("@/lib/billing/ledger");
      const broker = deps.sandboxBroker;
      await app.register(billingAdminRoutesPlugin, {
        authenticate: deps.authenticate,
        setSuspension: ledger.setBillingSuspension,
        listSuspended: ledger.listSuspendedAccounts,
        releaseSandboxes: broker ? (userId, why) => broker.releaseAllForUser(userId, "billing_suspended", why) : undefined,
      });
    }
    if (deps.sandboxBroker) {
      await app.register(sandboxRoutesPlugin, {
        authenticate: deps.authenticate,
        broker: deps.sandboxBroker,
      });
    }
  }

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, "unhandled error");
    const { status, body } = publicHttpError(error);
    return reply.code(status).send(body);
  });

  return app;
}

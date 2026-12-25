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
  /** Gateway turn-settle poll interval; tests shorten it. */
  gatewaySettlePollMs?: number;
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
      describeHost: deps.describeHost,
      sessionLauncher: deps.sessionLauncher,
      restoreNotes: deps.restoreNotes,
    });
    await app.register(gatewayPlugin, {
      prefix: "/api/opencode",
      authenticate: deps.authenticate,
      runtimeSessions: deps.runtimeSessions,
      runtime: deps.runtime,
      runtimeFor: deps.runtimeFor,
      onRuntimeUnreachable: deps.onRuntimeUnreachable,
      onTurnStart: deps.onTurnStart,
      onTurnEnd: deps.onTurnEnd,
      settlePollMs: options.gatewaySettlePollMs,
      turnRunner: deps.turnRunner,
    });
    if (options.withProduct !== false) await app.register(productPlugin, {
      uploadWorkspaceCsv: deps.uploadWorkspaceCsv,
      authenticate: deps.authenticate,
      closeProductSession: (input) =>
        closeProductSession({
          userId: input.userId,
          sessionId: input.sessionId,
          broker: deps.sandboxBroker ?? null,
          runtimeSessions: deps.runtimeSessions,
          queueStore: deps.sandboxQueueStore ?? null,
        }),
    });
    if (options.withProduct !== false) {
      const ledger = await import("@/lib/billing/ledger");
      const broker = deps.sandboxBroker;
      await app.register(billingAdminRoutesPlugin, {
        authenticate: deps.authenticate,
        setSuspension: ledger.setBillingSuspension,
        listSuspended: ledger.listSuspendedAccounts,
        releaseSandboxes: broker
          ? async (userId, why) => {
              await deps.sandboxQueueStore?.cancelAllForUser(userId);
              return broker.releaseAllForUser(userId, "billing_suspended", why);
            }
          : undefined,
      });
    }
    if (deps.sandboxBroker) {
      await app.register(sandboxRoutesPlugin, {
        authenticate: deps.authenticate,
        broker: deps.sandboxBroker,
        sessionNames: deps.sessionNames,
        queueStore: deps.sandboxQueueStore,
        queueDispatcher: deps.sandboxQueueDispatcher,
        eventHub: deps.sandboxEventHub,
        resolveWorkspace: deps.resolveWorkspace,
        productSessionExists: deps.productSessionExists,
        checkEligibility: deps.checkEligibility,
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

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
import { scpPlugin } from "./scp/plugin";
import { redactSearchCredential, searchPlugin } from "./search/plugin";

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
    logger:
      options.logger === false
        ? false
        : {
            level: config.LOG_LEVEL,
            serializers: {
              // A sandbox presents its credential in the search URL, because the
              // image can send it no other way (see SearchOptions).
              req(request) {
                return {
                  method: request.method,
                  url: redactSearchCredential(request.url ?? ""),
                  host: request.headers?.host,
                  remoteAddress: request.ip,
                  remotePort: request.socket?.remotePort,
                };
              },
            },
          },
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

  // The SCP Hub proxy sits beside the model Relay and authenticates the same
  // way, so a sandbox needs no credential beyond the one it already has.
  await app.register(scpPlugin, {
    prefix: "/scp/v1",
    relayKey: config.RELAY_KEY ?? "",
    upstreamBaseUrl: config.SCP_HUB_BASE_URL,
    upstreamApiKey: config.SCP_HUB_API_KEY ?? "",
    verifyToken: deps?.verifyRelayToken,
    requestTimeoutMs: config.SCP_REQUEST_TIMEOUT_MS,
  });

  // The search proxy sits beside the SCP proxy for the same reason: the sandbox
  // may not hold the upstream credential, so it presents the one it already has
  // and this route attaches ours.
  await app.register(searchPlugin, {
    prefix: "/search/v1",
    relayKey: config.RELAY_KEY ?? "",
    upstreamBaseUrl: config.WSA_BASE_URL,
    secretId: config.WSA_SECRET_ID ?? "",
    secretKey: config.WSA_SECRET_KEY ?? "",
    verifyToken: deps?.verifyRelayToken,
    allowUrlCredential: config.SEARCH_ALLOW_URL_CREDENTIAL,
    requestTimeoutMs: config.SEARCH_REQUEST_TIMEOUT_MS,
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
      sandboxRestoreNotice: deps.sandboxRestoreNotice,
      loadOpenCodeTranscript: deps.loadOpenCodeTranscript,
    });
    await app.register(gatewayPlugin, {
      prefix: "/api/opencode",
      authenticate: deps.authenticate,
      runtimeSessions: deps.runtimeSessions,
      runtime: deps.runtime,
      runtimeFor: deps.runtimeFor,
      onRuntimeUnreachable: deps.onRuntimeUnreachable,
      onTurnStarted: deps.onTurnStarted,
      onTurnEnded: deps.onTurnEnded,
      stagePromptFiles: deps.stagePromptFiles,
    });
    if (options.withProduct !== false) await app.register(productPlugin, {
      authenticate: deps.authenticate,
      closeProductSession: (input) =>
        closeProductSession({
          userId: input.userId,
          sessionId: input.sessionId,
          broker: deps.sandboxBroker ?? null,
          runtimeSessions: deps.runtimeSessions,
        }),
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

import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { bindingPlugin } from "./binding/plugin";
import { runtimeRoutesPlugin } from "./binding/runtime-routes";
import type { Config } from "./config";
import type { AppDeps } from "./deps";
import { gatewayPlugin } from "./gateway/plugin";
import { parseModelMap, relayPlugin } from "./relay/plugin";

export interface AppOptions {
  config: Config;
  /** Tests inject a fixed configuration; log to stdout by default. */
  logger?: boolean;
  /** The binding routes and the Gateway need them. Without deps the control plane only relays models. */
  deps?: AppDeps;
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
    await app.register(runtimeRoutesPlugin, { ...sessionRoutes, checkEligibility: deps.checkEligibility });
    await app.register(gatewayPlugin, {
      prefix: "/api/opencode",
      authenticate: deps.authenticate,
      runtimeSessions: deps.runtimeSessions,
      runtime: deps.runtime,
    });
  }

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, "unhandled error");
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    return reply.code(status).send({ error: status >= 500 ? "Internal error" : error.message });
  });

  return app;
}

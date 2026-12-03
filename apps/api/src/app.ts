import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import type { Config } from "./config";
import { parseModelMap, relayPlugin } from "./relay/plugin";
import type { BridgeDeps } from "./bridge/plugin";

export interface AppOptions {
  config: Config;
  /** Tests inject a fixed configuration; log to stdout by default. */
  logger?: boolean;
  /** Tests point the bridge at a fake OpenCode server. */
  bridgeDeps?: Partial<BridgeDeps>;
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { config } = options;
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

  if (config.AGENT_RUNTIME === "opencode") {
    const { bridgePlugin } = await import("./bridge/plugin");
    await app.register(bridgePlugin, { prefix: "/bridge", config, deps: options.bridgeDeps });
  }

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, "unhandled error");
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    return reply.code(status).send({ error: status >= 500 ? "Internal error" : error.message });
  });

  return app;
}

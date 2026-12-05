import type { AppDeps } from "./deps";
import { loadConfig } from "./config";

async function main() {
  // Validate before any module that touches the database is imported.
  const config = loadConfig();
  // Only the opencode runtime reads the database and COS; the relay alone needs neither.
  let deps: AppDeps | undefined;
  if (config.AGENT_RUNTIME === "opencode") {
    const { createProductionDeps } = await import("./deps");
    deps = await createProductionDeps(config);
  }
  const { buildApp } = await import("./app");
  const app = await buildApp({ config, deps });

  app.addHook("onClose", async () => {
    const { closeDb } = await import("@/lib/db");
    await closeDb();
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

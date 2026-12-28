import type { AppDeps } from "./deps";
import { loadConfig } from "./config";

async function main() {
  // Validate before any module that touches the database is imported.
  const config = loadConfig();
  const { runMigrations } = await import("@/lib/db/migrate");
  await runMigrations();
  const { assertBillingSchema } = await import("@/lib/billing/database");
  await assertBillingSchema();
  const { createProductionDeps } = await import("./deps");
  const deps: AppDeps = await createProductionDeps(config);
  const { buildApp } = await import("./app");
  const app = await buildApp({ config, deps });

  if (deps.sandboxBroker) {
    const { startBrokerMaintenance } = await import("./broker/maintenance");
    const maintenance = startBrokerMaintenance(deps.sandboxBroker, {
      onError: (error) => app.log.error({ err: error }, "sandbox maintenance failed"),
    });
    app.addHook("onClose", () => maintenance.stop());
  }

  if (deps.sandboxQueueDispatcher) {
    deps.sandboxQueueDispatcher.start();
    app.addHook("onClose", () => deps.sandboxQueueDispatcher!.stop());
  }

  app.addHook("onClose", async () => {
    await deps.telemetry?.batcher?.close();
  });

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

import type { Pool } from "mysql2/promise";
import { SandboxBroker, type BrokerDeps } from "./broker";
import { readBrokerConfig, type BrokerConfig, type EnvSource } from "./config";
import { SandboxConfigError } from "./errors";
import { MysqlSandboxStore } from "./mysql-store";
import { DockerSandboxProvider } from "./providers/docker";
import type { SandboxProvider } from "./types";

export * from "./types";
export * from "./errors";
export { SandboxBroker, type BrokerDeps, type ReapSummary, type ReconcileSummary, type Watermark } from "./broker";
export { readBrokerConfig, assertRuntimeEnvAllowed, FREE_PERIOD_MAX_PER_USER, type BrokerConfig } from "./config";
export { GENERAL_TIER, resolveTier } from "./tiers";
export { MemorySandboxStore, type SandboxStore } from "./store";
export { MysqlSandboxStore } from "./mysql-store";
export { FakeSandboxProvider } from "./providers/fake";
export { DockerSandboxProvider } from "./providers/docker";
export { startBrokerMaintenance, type MaintenanceHandle, type MaintenanceOptions } from "./maintenance";

export function createProvider(config: BrokerConfig): SandboxProvider {
  switch (config.provider) {
    case "docker":
      return new DockerSandboxProvider({ config: config.docker });
    case "ags":
    case "cvm":
      throw new SandboxConfigError(
        `SANDBOX_PROVIDER=${config.provider} is not implemented yet; use docker for local work`,
      );
  }
}

/**
 * Build the broker from environment for the control plane. Pass the shared
 * mysql2 pool (src/lib/db getPool()).
 */
export function createBrokerFromEnv(
  pool: Pool,
  overrides: Partial<Omit<BrokerDeps, "config" | "store" | "provider">> = {},
  env: EnvSource = process.env,
): SandboxBroker {
  const config = readBrokerConfig(env);
  return new SandboxBroker({
    ...overrides,
    config,
    store: new MysqlSandboxStore(pool),
    provider: createProvider(config),
  });
}

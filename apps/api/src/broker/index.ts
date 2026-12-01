import type { Pool } from "mysql2/promise";
import { readCosConfig } from "../../../../src/lib/storage/cos-config";
import { CosBlobStore } from "./checkpoint/blob-store";
import { RuntimeCheckpoints, type SessionDescription } from "./checkpoint/runtime-checkpoints";
import { SandboxBroker, type BrokerDeps } from "./broker";
import { readBrokerConfig, type BrokerConfig, type EnvSource } from "./config";
import { SandboxConfigError } from "./errors";
import { MysqlSandboxStore } from "./mysql-store";
import { DockerSandboxProvider } from "./providers/docker";
import type { CheckpointHooks, SandboxProvider, SandboxRecord } from "./types";

export * from "./types";
export * from "./errors";
export { SandboxBroker, type BrokerDeps, type ReapSummary, type ReconcileSummary, type Watermark } from "./broker";
export { readBrokerConfig, assertRuntimeEnvAllowed, FREE_PERIOD_MAX_PER_USER, type BrokerConfig } from "./config";
export { GENERAL_TIER, resolveTier } from "./tiers";
export { MemorySandboxStore, type SandboxStore } from "./store";
export { MysqlSandboxStore } from "./mysql-store";
export { FakeSandboxProvider } from "./providers/fake";
export { DockerSandboxProvider } from "./providers/docker";
export { RuntimeCheckpoints, type CheckpointManifest, type SessionDescription } from "./checkpoint/runtime-checkpoints";
export { CosBlobStore, MemoryBlobStore, type BlobStore } from "./checkpoint/blob-store";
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

/** L2 checkpoints from config: COS of this environment, or none. */
export function createCheckpoints(
  config: BrokerConfig,
  provider: SandboxProvider,
  env: EnvSource,
  describeSession?: (record: SandboxRecord) => Promise<SessionDescription>,
): CheckpointHooks | undefined {
  if (config.checkpoints === "off") return undefined;
  const cos = readCosConfig(env);
  if (!cos) {
    if (config.checkpoints === "cos") {
      throw new SandboxConfigError("SANDBOX_CHECKPOINTS=cos needs COS_BUCKET, COS_REGION, COS_SECRET_ID and COS_SECRET_KEY");
    }
    return undefined;
  }
  return new RuntimeCheckpoints({
    provider,
    blobs: new CosBlobStore(cos),
    keyPrefix: cos.keyPrefix,
    statePaths: config.runtimeStatePaths,
    describeSession,
  });
}

/**
 * Build the broker from environment for the control plane. Pass the shared
 * mysql2 pool (src/lib/db getPool()).
 */
export function createBrokerFromEnv(
  pool: Pool,
  overrides: Partial<Omit<BrokerDeps, "config" | "store" | "provider" | "checkpoints">> & {
    describeSession?: (record: SandboxRecord) => Promise<SessionDescription>;
  } = {},
  env: EnvSource = process.env,
): SandboxBroker {
  const config = readBrokerConfig(env);
  const provider = createProvider(config);
  const { describeSession, ...rest } = overrides;
  return new SandboxBroker({
    ...rest,
    config,
    store: new MysqlSandboxStore(pool),
    provider,
    checkpoints: config.mode === "off" ? undefined : createCheckpoints(config, provider, env, describeSession),
  });
}

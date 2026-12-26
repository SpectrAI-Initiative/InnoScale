import type { Pool } from "mysql2/promise";
import { readControlPlaneEnv } from "../../../../src/lib/control-plane-env";
import { readCosConfig } from "../../../../src/lib/storage/cos-config";
import { putObjectBytes } from "../../../../src/lib/storage/cos-client";
import { CosBlobStore } from "./checkpoint/blob-store";
import { RuntimeCheckpoints, type SessionDescription } from "./checkpoint/runtime-checkpoints";
import { SandboxBroker, type BrokerDeps } from "./broker";
import { readBrokerConfig, type BrokerConfig, type EnvSource } from "./config";
import { SandboxConfigError } from "./errors";
import { MysqlSandboxStore } from "./mysql-store";
import { DockerSandboxProvider } from "./providers/docker";
import { AgsSandboxProvider, agsSubPath, workspaceObjectKey } from "./providers/ags";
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
export { AgsSandboxProvider, buildAgsToolSpec } from "./providers/ags";
export { RuntimeCheckpoints, type CheckpointManifest, type SessionDescription } from "./checkpoint/runtime-checkpoints";
export { CosBlobStore, MemoryBlobStore, type BlobStore } from "./checkpoint/blob-store";
export { startBrokerMaintenance, type MaintenanceHandle, type MaintenanceOptions } from "./maintenance";

/** Only Docker shares the API filesystem. Use the actual AGS mount, never a local shadow copy. */
export function createAgsCsvWriter(config: BrokerConfig["ags"], env: EnvSource = process.env) {
  const cos = readCosConfig(env);
  return async (folder: string, name: string, content: string) => {
    const storage = config.workspaceStorage;
    if (!cos || !storage || !("cos" in storage)) {
      throw new SandboxConfigError("CSV upload needs a configured AGS COS workspace mount");
    }
    const subPath = agsSubPath(config.pathMap, folder);
    const key = workspaceObjectKey(storage.cos.bucketPath, subPath, name);
    await putObjectBytes(
      { ...cos, bucket: storage.cos.bucketName, region: config.region },
      key, Buffer.from(content, "utf8"), "text/csv; charset=utf-8", { createOnly: true },
    );
  };
}

export function createProvider(config: BrokerConfig, env: EnvSource = process.env): SandboxProvider {
  switch (config.provider) {
    case "docker":
      return new DockerSandboxProvider({ config: config.docker });
    case "ags": {
      // Control-plane credentials (SSM); never passed into a sandbox.
      const secretId = env.TENCENTCLOUD_SECRET_ID?.trim();
      const secretKey = env.TENCENTCLOUD_SECRET_KEY?.trim();
      if (!secretId || !secretKey) {
        throw new SandboxConfigError("SANDBOX_PROVIDER=ags needs TENCENTCLOUD_SECRET_ID and TENCENTCLOUD_SECRET_KEY");
      }
      if (config.ags.pathMap.length === 0) {
        throw new SandboxConfigError("SANDBOX_PROVIDER=ags needs SANDBOX_AGS_PATH_MAP (workspace path → SubPath in the workspace mount)");
      }
      const cos = readCosConfig(env);
      return new AgsSandboxProvider({
        config: config.ags,
        controlPlane: readControlPlaneEnv(env),
        credentials: { secretId, secretKey },
        // The control plane's COS credentials create each session's workspace
        // prefix; the CAM user needs PutObject on the workspace bucket path.
        prepareWorkspace: cos
          ? (bucketName, markerKey) =>
              putObjectBytes({ ...cos, bucket: bucketName, region: config.ags.region }, markerKey, Buffer.alloc(0)).then(() => undefined)
          : undefined,
      });
    }
    case "cvm":
      throw new SandboxConfigError("SANDBOX_PROVIDER=cvm is not implemented; it is the fallback if AGS falls short");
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
  if (!provider.exec || provider.supportsRestore === false) {
    const why = provider.supportsRestore === false
      ? "cannot restore runtime state before the runtime starts"
      : "cannot run commands in a sandbox yet";
    if (config.checkpoints === "cos") {
      throw new SandboxConfigError(`SANDBOX_CHECKPOINTS=cos is not available with SANDBOX_PROVIDER=${provider.name} yet: ${why}`);
    }
    console.warn(`[sandbox-broker] checkpoints are off: provider ${provider.name} ${why}`);
    return undefined;
  }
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
  const provider = createProvider(config, env);
  const { describeSession, ...rest } = overrides;
  return new SandboxBroker({
    ...rest,
    config,
    store: new MysqlSandboxStore(pool, readControlPlaneEnv(env)),
    provider,
    checkpoints: config.mode === "off" ? undefined : createCheckpoints(config, provider, env, describeSession),
  });
}

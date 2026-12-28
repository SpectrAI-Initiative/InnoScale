import { z } from "zod";
import { SandboxConfigError } from "./errors";
import type { ProviderName, RuntimeImage, SandboxTierId } from "./types";

/** 限免期硬顶（Sandbox 需求 §3.5）。Config may lower it, never raise it. */
export const FREE_PERIOD_MAX_PER_USER = 2;

export type SandboxMode = "off" | "remote";

export type DockerSnapshotMode = "off" | "mock_ok" | "fail_auth" | "fail_quota";

export interface DockerProviderConfig {
  /** Docker network the runtime containers join. */
  network: string;
  /** "network": control plane reaches the container IP (Linux host or same network).
   *  "published": publish the runtime port on 127.0.0.1 (Docker Desktop). */
  endpointMode: "network" | "published";
  /** Map from workspace path prefix (as stored) to host mount source. */
  pathMap: Array<{ from: string; to: string }>;
  /** Pass --storage-opt size=…G (needs overlay2 on xfs with pquota). */
  enforceDiskQuota: boolean;
  /**
   * "required": the network must have been prepared by host/sandbox-network.sh
   * (icc off + host firewall). "off": create a plain icc-off network when missing
   * (tests and laptops without root); sandboxes can still reach internal networks.
   */
  isolation: "required" | "off";
  /** Local AGS snapshot simulation mode for fault-injection testing. */
  snapshotMode?: DockerSnapshotMode;
}

export type AgsStorageConfig =
  | { cos: { bucketName: string; bucketPath: string; endpoint?: string } }
  | { cfs: { fileSystemId: string; path: string } };

export interface AgsConfig {
  region: string;
  toolName: string;
  /** Namespaces this control plane's sandboxes on a shared Tencent account. */
  controlPlane: string;
  domain: string;
  instanceTimeout: string;
  workspaceMount: string;
  pathMap: Array<{ from: string; to: string }>;
  /** Needed when restoring from a snapshot, which has no tool storage mounts. */
  workspaceStorage?: AgsStorageConfig;
  dataStorage?: AgsStorageConfig;
}

export interface BrokerConfig {
  mode: SandboxMode;
  /** auto: on when COS is configured; cos: required; off: release records checkpoint_skipped. */
  checkpoints: "auto" | "cos" | "off";
  /** Absolute paths inside the sandbox holding runtime state (OpenCode SQLite …). */
  runtimeStatePaths: string[];
  provider: ProviderName;
  defaultTier: SandboxTierId;
  maxPerUser: number;
  maxInstances: number;
  idleTtlSec: number;
  /** Second-level TTL: how long a `paused` sandbox is kept before it is released for good. */
  pausedTtlSec: number;
  checkpointIntervalSec: number;
  createTimeoutSec: number;
  runtime: RuntimeImage;
  breaker: { windowSec: number; minSamples: number; failureRate: number; cooldownSec: number };
  docker: DockerProviderConfig;
  ags: AgsConfig;
}

const bool = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((v) => v === "true" || v === "1");
const int = (def: number, min: number) =>
  z.coerce.number().int().min(min).optional().transform((v) => v ?? def);

const envSchema = z.object({
  SANDBOX_MODE: z.enum(["off", "remote", "local_exec"]).optional().default("off"),
  SANDBOX_PROVIDER: z.enum(["docker", "ags", "cvm"]).optional().default("ags"),
  SANDBOX_DEFAULT_TIER: z.enum(["general"]).optional().default("general"),
  SANDBOX_MAX_PER_USER: int(FREE_PERIOD_MAX_PER_USER, 1),
  SANDBOX_MAX_INSTANCES: int(20, 1),
  SANDBOX_IDLE_TTL_SEC: int(1800, 60),
  // 24h: long enough to resume the next working day, short enough that a week of
  // abandoned sessions cannot wedge the AGS snapshot quota (10 per account).
  SANDBOX_PAUSED_TTL_SEC: int(86_400, 300),
  SANDBOX_CHECKPOINT_INTERVAL_SEC: int(0, 0),
  SANDBOX_CHECKPOINTS: z.enum(["auto", "cos", "off"]).optional().default("auto"),
  SANDBOX_RUNTIME_STATE_PATHS: z.string().trim().optional().default(""),
  SANDBOX_CREATE_TIMEOUT_SEC: int(90, 5),
  SANDBOX_RUNTIME_IMAGE: z.string().trim().min(1).optional(),
  SANDBOX_RUNTIME_PIN: z.string().trim().min(1).optional(),
  SANDBOX_RUNTIME_PORT: int(4096, 1),
  SANDBOX_RUNTIME_COMMAND: z.string().trim().optional(),
  SANDBOX_RUNTIME_HEALTH_PATH: z.string().trim().optional().default("/"),
  SANDBOX_BREAKER_WINDOW_SEC: int(300, 10),
  SANDBOX_BREAKER_MIN_SAMPLES: int(20, 1),
  SANDBOX_BREAKER_COOLDOWN_SEC: int(60, 1),
  SANDBOX_DOCKER_ALLOWED: bool,
  SANDBOX_DOCKER_ALLOW_CUSTOM_PER_USER: bool,
  SANDBOX_DOCKER_NETWORK: z.string().trim().optional().default("innoscale-sandbox"),
  SANDBOX_DOCKER_ENDPOINT: z.enum(["network", "published"]).optional().default("network"),
  SANDBOX_DOCKER_PATH_MAP: z.string().trim().optional().default(""),
  SANDBOX_DOCKER_DISK_QUOTA: bool,
  SANDBOX_DOCKER_ISOLATION: z.enum(["required", "off"]).optional().default("required"),
  /** Namespaces this control plane's sandboxes on a shared Tencent account. */
  CONTROL_PLANE_ENV: z.string().trim().optional().default("prod"),
  SANDBOX_DOCKER_SNAPSHOT_MODE: z.enum(["off", "mock_ok", "fail_auth", "fail_quota"]).optional().default("off"),
  SANDBOX_AGS_REGION: z.string().trim().optional().default("ap-shanghai"),
  SANDBOX_AGS_TOOL_NAME: z.string().trim().optional().default(""),
  SANDBOX_AGS_DOMAIN: z.string().trim().optional(),
  SANDBOX_AGS_INSTANCE_TIMEOUT: z.string().trim().regex(/^\d+[smh]$/).optional().default("24h"),
  SANDBOX_AGS_WORKSPACE_MOUNT: z.string().trim().optional().default("workspace"),
  SANDBOX_AGS_PATH_MAP: z.string().trim().optional().default(""),
  SANDBOX_AGS_WORKSPACE_STORAGE: z.string().trim().optional(),
  SANDBOX_AGS_DATA_STORAGE: z.string().trim().optional(),
});

function isMappedPath(value: string | undefined): boolean {
  if (!value) return false;
  // Stored paths are POSIX. The docker host side may be a Windows path.
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function parsePathMap(raw: string, name = "SANDBOX_DOCKER_PATH_MAP"): Array<{ from: string; to: string }> {
  if (!raw) return [];
  return raw.split(",").map((pair) => {
    const [from, to] = pair.split("=").map((s) => s?.trim());
    if (!from?.startsWith("/") || !isMappedPath(to)) {
      throw new SandboxConfigError(
        `${name} entry "${pair}" must look like /stored/path=/target/path`,
      );
    }
    const host = to!.replace(/\\/g, "/").replace(/\/+$/, "");
    return { from: from.replace(/\/+$/, ""), to: host };
  });
}

/**
 * /data/opencode holds OpenCode's SQLite database, which chmods its file at
 * start. A COS mount (virtiofs) refuses chmod (EPERM) and the runtime never
 * answers; SQLite on object storage cannot lock reliably either. Measured on
 * AGS with v2.4.3, 2026-12-10. Keep the data directory on the sandbox disk
 * (checkpoints carry it) or put it on CFS.
 */
function dataStorageOrNone(storage: AgsStorageConfig | undefined): AgsStorageConfig | undefined {
  if (storage && "cos" in storage) {
    throw new SandboxConfigError(
      "SANDBOX_AGS_DATA_STORAGE cannot be COS: OpenCode's SQLite under /data/opencode cannot chmod on a COS mount and the runtime never starts. Leave it unset (checkpoints carry the data directory) or use CFS",
    );
  }
  return storage;
}

function parseAgsStorage(raw: string | undefined, name: string): AgsStorageConfig | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SandboxConfigError(`${name} must be JSON`);
  }
  const value = parsed as { cos?: { bucketName?: unknown; bucketPath?: unknown; endpoint?: unknown }; cfs?: { fileSystemId?: unknown; path?: unknown } };
  if (value?.cos && typeof value.cos.bucketName === "string" && typeof value.cos.bucketPath === "string") {
    return { cos: { bucketName: value.cos.bucketName, bucketPath: value.cos.bucketPath, ...(typeof value.cos.endpoint === "string" ? { endpoint: value.cos.endpoint } : {}) } };
  }
  if (value?.cfs && typeof value.cfs.fileSystemId === "string" && typeof value.cfs.path === "string") {
    return { cfs: { fileSystemId: value.cfs.fileSystemId, path: value.cfs.path } };
  }
  throw new SandboxConfigError(`${name} must be {"cos":{"bucketName","bucketPath"}} or {"cfs":{"fileSystemId","path"}}`);
}

export type EnvSource = Record<string, string | undefined>;

export function readBrokerConfig(env: EnvSource = process.env): BrokerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new SandboxConfigError(`Invalid sandbox config ${issue.path.join(".")}: ${issue.message}`);
  }
  const e = parsed.data;

  if (e.SANDBOX_MODE === "local_exec") {
    // Sandbox 需求 §4.5 / §10.6: local_exec means "run tools on the app host".
    // The OpenCode runtime always runs in a sandbox, so this mode has no meaning here.
    throw new SandboxConfigError(
      'SANDBOX_MODE=local_exec is not supported; use SANDBOX_MODE=remote with SANDBOX_PROVIDER=docker for local work',
    );
  }
  const allowCustomPerUser =
    e.SANDBOX_PROVIDER === "docker" &&
    e.SANDBOX_DOCKER_ALLOWED &&
    e.SANDBOX_DOCKER_ALLOW_CUSTOM_PER_USER;
  if (e.SANDBOX_MAX_PER_USER > FREE_PERIOD_MAX_PER_USER && !allowCustomPerUser) {
    throw new SandboxConfigError(
      `SANDBOX_MAX_PER_USER cannot exceed ${FREE_PERIOD_MAX_PER_USER} during the free period`,
    );
  }
  if (e.SANDBOX_MODE === "remote" && e.SANDBOX_PROVIDER === "docker" && !e.SANDBOX_DOCKER_ALLOWED) {
    // The docker provider runs sandboxes on the app host: fine for local/dev,
    // forbidden online. Only the local env template sets this flag.
    throw new SandboxConfigError(
      "SANDBOX_PROVIDER=docker needs SANDBOX_DOCKER_ALLOWED=true and must not be used online",
    );
  }
  if (e.SANDBOX_MODE === "remote" && e.SANDBOX_PROVIDER === "ags" && !e.SANDBOX_AGS_TOOL_NAME) {
    throw new SandboxConfigError("SANDBOX_AGS_TOOL_NAME is required when SANDBOX_PROVIDER=ags");
  }
  if (e.SANDBOX_MODE === "remote" && !e.SANDBOX_RUNTIME_IMAGE) {
    throw new SandboxConfigError("SANDBOX_RUNTIME_IMAGE is required when SANDBOX_MODE=remote");
  }

  const runtimeStatePaths = e.SANDBOX_RUNTIME_STATE_PATHS
    ? e.SANDBOX_RUNTIME_STATE_PATHS.split(",").map((p) => p.trim()).filter(Boolean)
    : [];
  for (const p of runtimeStatePaths) {
    if (!p.startsWith("/") || p === "/" || p.split("/").includes("..")) {
      throw new SandboxConfigError(`SANDBOX_RUNTIME_STATE_PATHS entry "${p}" must be an absolute path below /`);
    }
  }

  return {
    mode: e.SANDBOX_MODE,
    checkpoints: e.SANDBOX_CHECKPOINTS,
    runtimeStatePaths,
    provider: e.SANDBOX_PROVIDER,
    defaultTier: e.SANDBOX_DEFAULT_TIER,
    maxPerUser: e.SANDBOX_MAX_PER_USER,
    maxInstances: e.SANDBOX_MAX_INSTANCES,
    idleTtlSec: e.SANDBOX_IDLE_TTL_SEC,
    pausedTtlSec: e.SANDBOX_PAUSED_TTL_SEC,
    checkpointIntervalSec: e.SANDBOX_CHECKPOINT_INTERVAL_SEC,
    createTimeoutSec: e.SANDBOX_CREATE_TIMEOUT_SEC,
    runtime: {
      pinId: e.SANDBOX_RUNTIME_PIN ?? pinFromImage(e.SANDBOX_RUNTIME_IMAGE),
      image: e.SANDBOX_RUNTIME_IMAGE ?? "",
      port: e.SANDBOX_RUNTIME_PORT,
      command: e.SANDBOX_RUNTIME_COMMAND ? e.SANDBOX_RUNTIME_COMMAND.split(/\s+/) : undefined,
      healthPath: e.SANDBOX_RUNTIME_HEALTH_PATH.startsWith("/")
        ? e.SANDBOX_RUNTIME_HEALTH_PATH
        : `/${e.SANDBOX_RUNTIME_HEALTH_PATH}`,
    },
    breaker: {
      windowSec: e.SANDBOX_BREAKER_WINDOW_SEC,
      minSamples: e.SANDBOX_BREAKER_MIN_SAMPLES,
      failureRate: 0.05,
      cooldownSec: e.SANDBOX_BREAKER_COOLDOWN_SEC,
    },
    docker: {
      network: e.SANDBOX_DOCKER_NETWORK,
      endpointMode: e.SANDBOX_DOCKER_ENDPOINT,
      pathMap: parsePathMap(e.SANDBOX_DOCKER_PATH_MAP),
      enforceDiskQuota: e.SANDBOX_DOCKER_DISK_QUOTA,
      isolation: e.SANDBOX_DOCKER_ISOLATION,
      snapshotMode: e.SANDBOX_DOCKER_SNAPSHOT_MODE,
    },
    ags: {
      region: e.SANDBOX_AGS_REGION,
      toolName: e.SANDBOX_AGS_TOOL_NAME,
      controlPlane: e.CONTROL_PLANE_ENV,
      domain: e.SANDBOX_AGS_DOMAIN || `${e.SANDBOX_AGS_REGION}.tencentags.com`,
      instanceTimeout: e.SANDBOX_AGS_INSTANCE_TIMEOUT,
      workspaceMount: e.SANDBOX_AGS_WORKSPACE_MOUNT,
      pathMap: parsePathMap(e.SANDBOX_AGS_PATH_MAP, "SANDBOX_AGS_PATH_MAP"),
      workspaceStorage: parseAgsStorage(e.SANDBOX_AGS_WORKSPACE_STORAGE, "SANDBOX_AGS_WORKSPACE_STORAGE"),
      dataStorage: dataStorageOrNone(parseAgsStorage(e.SANDBOX_AGS_DATA_STORAGE, "SANDBOX_AGS_DATA_STORAGE")),
    },
  };
}

/** `innoscale-opencode-runtime:<pinId>` → `<pinId>` (OpenCode 需求 §6.4.6). */
export function pinFromImage(image: string | undefined): string | null {
  if (!image) return null;
  const match = /^(?:.*\/)?innoscale-opencode-runtime:([^@\s]+)$/.exec(image);
  return match ? match[1] : null;
}

/**
 * Sandbox 需求 §5.7 / OpenCode 需求 §2.3: no long-lived platform secrets in a
 * sandbox. Short-lived relay credentials must use the INNOSCALE_RELAY_ prefix.
 */
/**
 * A platform credential, by the shape of its name. The sandbox runs the model's
 * shell as the same uid as the agent, so anything here is readable by whatever
 * the model decides to run; the only credentials allowed in are short-lived and
 * bound to one sandbox.
 *
 * These are three patterns rather than one because a name can be credential-
 * shaped in three different ways, and the end-anchored form alone let real ones
 * through: TENCENT_WSA_SECRET_KEY and TENCENT_WSA_SECRET_ID are permanent CAM
 * credentials, and both passed when only /SECRET$/ was checked.
 */
const SECRET_SHAPED = /(KEY|SECRET|PASSWORD|PASSWD|TOKEN|CREDENTIALS?|_PAT|_AK|_SK)$/;
const SECRET_SUBSTRING = /(SECRET|CREDENTIAL|PRIVATE_KEY|APIKEY)/;
const SECRET_PREFIX = /^(TENCENT|COS_|AUTH_|DATABASE_|AWS_|GITHUB_)/;

export function assertRuntimeEnvAllowed(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) {
      throw new SandboxConfigError(`Invalid runtime env name "${key}"`);
    }
    const secretLike = SECRET_SHAPED.test(key) || SECRET_SUBSTRING.test(key) || SECRET_PREFIX.test(key);
    // The sandbox's own basic-auth password. The control plane generates it and
    // the Gateway presents it; it is not a platform credential.
    const sandboxOwnPassword = key === "OPENCODE_PASSWORD" || key === "OPENCODE_SERVER_PASSWORD";
    // A public key is non-secret by construction; the Ed25519 runtime ticket
    // design hands the sandbox one so it can verify what the control plane signs.
    const publicKey = /_PUBLIC_KEY$/.test(key);
    if (secretLike && !key.startsWith("INNOSCALE_RELAY_") && !sandboxOwnPassword && !publicKey) {
      throw new SandboxConfigError(
        `Runtime env "${key}" looks like a platform secret; only short-lived INNOSCALE_RELAY_* credentials may enter a sandbox`,
      );
    }
    out[key] = value;
  }
  return out;
}

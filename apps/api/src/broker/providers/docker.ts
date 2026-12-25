import { execFile, spawn } from "child_process";
import { chmod } from "fs/promises";
import path from "path";
import type { DockerProviderConfig } from "../config";
import { SandboxConfigError, SandboxProviderError } from "../errors";
import type {
  LiveProviderInstance,
  ProviderCreateInput,
  ProviderInstance,
  RuntimeImage,
  SandboxProvider,
} from "../types";

/** Runs `docker <args>` and returns stdout. Injected so tests need no Docker. */
export type DockerRunner = (args: string[], signal?: AbortSignal) => Promise<string>;

export const defaultDockerRunner: DockerRunner = (args, signal) =>
  new Promise((resolve, reject) => {
    execFile("docker", args, { signal, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || error.message).trim().split("\n").slice(-3).join(" ");
        reject(new Error(`docker ${args[0]} failed: ${detail}`));
      } else {
        resolve(stdout);
      }
    });
  });

/** Binary-safe docker call with optional stdin (docker cp -, docker exec -i). */
export type DockerBinaryRunner = (
  args: string[],
  options?: { input?: Buffer; signal?: AbortSignal; timeoutMs?: number },
) => Promise<{ stdout: Buffer; stderr: string; exitCode: number }>;

export const defaultDockerBinaryRunner: DockerBinaryRunner = (args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", args, { signal: options.signal, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs) {
      timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    }
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.length < 8192) err += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out), stderr: err, exitCode: code ?? -1 });
    });
    child.stdin.on("error", () => undefined); // process may exit before reading stdin
    child.stdin.end(options.input ?? undefined);
  });

export type HealthProbe = (url: string, signal?: AbortSignal) => Promise<boolean>;

/** Any HTTP answer below 500 means the runtime is listening. */
export const defaultHealthProbe: HealthProbe = async (url, signal) => {
  try {
    const response = await fetch(url, { signal, redirect: "manual" });
    await response.body?.cancel();
    return response.status < 500;
  } catch {
    return false;
  }
};

const LABEL = "innoscale.sandbox";
/** Where the workspace folder is mounted inside a docker sandbox. */
export const DOCKER_CONTAINER_WORKDIR = "/workspace";

export interface DockerProviderOptions {
  config: DockerProviderConfig;
  run?: DockerRunner;
  runBinary?: DockerBinaryRunner;
  probe?: HealthProbe;
  healthIntervalMs?: number;
}

/**
 * Local provider: one container per sandbox on the app host. For local and
 * daily-dev work only — config refuses it unless SANDBOX_DOCKER_ALLOWED=true.
 */
export class DockerSandboxProvider implements SandboxProvider {
  readonly name = "docker" as const;
  snapshotState?: (providerRef: string) => Promise<unknown>;
  dropState?: (state: unknown) => Promise<void>;
  private readonly config: DockerProviderConfig;
  private readonly run: DockerRunner;
  private readonly runBinary: DockerBinaryRunner;
  private readonly probe: HealthProbe;
  private readonly healthIntervalMs: number;
  private networkReady = false;
  /** Password baked into a container at create time. Empty string means the container has none. */
  private readonly passwords = new Map<string, string | null>();
  /** Raw `docker inspect` env text, shared by password and relay-key reads. */
  private readonly envText = new Map<string, string>();

  constructor(options: DockerProviderOptions) {
    this.config = options.config;
    this.run = options.run ?? defaultDockerRunner;
    this.runBinary = options.runBinary ?? defaultDockerBinaryRunner;
    this.probe = options.probe ?? defaultHealthProbe;
    this.healthIntervalMs = options.healthIntervalMs ?? 500;
    if (this.config.snapshotMode === "fail_auth") {
      this.snapshotState = async () => {
        throw new SandboxProviderError(
          "CreateSandboxSnapshot failed: AuthFailure.UnauthorizedOperation: Unauthorized operation (simulated)",
        );
      };
    } else if (this.config.snapshotMode === "fail_quota") {
      this.snapshotState = async () => {
        throw new SandboxProviderError(
          "CreateSandboxSnapshot failed: LimitExceeded.SandboxSnapshot: Current: 10, Max: 10 (simulated)",
        );
      };
    } else if (this.config.snapshotMode === "mock_ok") {
      this.snapshotState = async (providerRef) => ({
        kind: "docker-mock-snapshot",
        snapshotId: `snap-mock-${providerRef.slice(0, 20)}-${Date.now()}`,
      });
      this.dropState = async () => undefined;
    }
  }

  /** Map the stored workspace path to the host directory to bind-mount (L0). */
  hostPathFor(workspacePath: string): string {
    const normalized = path.posix.normalize(workspacePath);
    if (!normalized.startsWith("/") || normalized.split("/").includes("..")) {
      throw new SandboxConfigError(`Workspace path "${workspacePath}" must be absolute`);
    }
    if (this.config.pathMap.length === 0) return normalized;
    for (const { from, to } of this.config.pathMap) {
      if (normalized === from || normalized.startsWith(`${from}/`)) {
        return to + normalized.slice(from.length);
      }
    }
    throw new SandboxConfigError(
      `Workspace path "${workspacePath}" is outside SANDBOX_DOCKER_PATH_MAP; refusing to mount it`,
    );
  }

  containerName(sandboxId: string): string {
    return `innoscale-${sandboxId.replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
  }

  async create(input: ProviderCreateInput, signal?: AbortSignal): Promise<ProviderInstance> {
    if (!input.runtime.image) throw new SandboxConfigError("SANDBOX_RUNTIME_IMAGE is not set");
    const hostPath = this.hostPathFor(input.workspacePath);
    await this.ensureNetwork(signal);
    // The runtime image drops to uid 1000. A local workspace owned by the
    // control-plane uid (often 700/755) makes that entrypoint exit before it
    // listens, and create then times out. Opening the mount is local-dev only.
    if (this.config.isolation === "off") await loosenMountForRuntimeUser(hostPath, this.config.pathMap);

    const name = this.containerName(input.sandboxId);
    const args = [
      "create",
      "--name", name,
      "--label", `${LABEL}=1`,
      "--label", `${LABEL}.id=${input.sandboxId}`,
      "--label", `${LABEL}.user=${input.userId}`,
      "--label", `${LABEL}.session=${input.sessionId}`,
      "--label", `${LABEL}.pin=${input.runtime.pinId ?? "unknown"}`,
      "--label", `${LABEL}.network=${this.config.network}`,
      // PID 1 forwards stop signals and reaps zombies left by agent shell commands.
      "--init",
      "--network", this.config.network,
      "--cpus", String(input.tier.cpu),
      "--memory", `${input.tier.memoryMiB}m`,
      "--memory-swap", `${input.tier.memoryMiB}m`,
      "--pids-limit", "4096",
      "--security-opt", "no-new-privileges",
      "--cap-drop", "ALL",
      "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER",
      "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL",
      "--mount", `type=bind,source=${hostPath},target=${DOCKER_CONTAINER_WORKDIR}`,
      "--workdir", DOCKER_CONTAINER_WORKDIR,
      "--env", `INNOSCALE_SANDBOX_ID=${input.sandboxId}`,
      "--env", `INNOSCALE_WORKSPACE_DIR=${DOCKER_CONTAINER_WORKDIR}`,
    ];
    // Windows Docker Desktop VirtioFS mounts NTFS folders as root:root 0755,
    // blocking the image's default uid=999 from writing under /workspace.
    if (this.config.isolation === "off" && /^[A-Za-z]:[\\/]/.test(hostPath)) {
      args.push("--user", "0:0");
    }
    if (this.config.enforceDiskQuota) args.push("--storage-opt", `size=${input.tier.diskGiB}G`);
    if (this.config.endpointMode === "published") {
      args.push("--publish", `127.0.0.1::${input.runtime.port}`);
    }
    for (const [key, value] of Object.entries(input.env)) args.push("--env", `${key}=${value}`);
    args.push(input.runtime.image, ...(input.runtime.command ?? []));

    try {
      await this.run(args, signal);
      if (input.initialState) {
        // Restore runtime state (L2) before the runtime starts, so it never
        // opens a database that is being replaced underneath it.
        const copied = await this.runBinary(["cp", "-", `${name}:/`], { input: input.initialState, signal });
        if (copied.exitCode !== 0) throw new Error(`docker cp of runtime state failed: ${copied.stderr.trim()}`);
      }
      await this.run(["start", name], signal);
      const endpoint = await this.endpointFor(name, input.runtime.port, signal);
      await this.waitHealthy(`${endpoint}${input.runtime.healthPath}`, signal);
      return { providerRef: name, endpoint };
    } catch (error) {
      await this.destroy(name).catch(() => undefined);
      if (error instanceof SandboxConfigError) throw error;
      throw new SandboxProviderError(error instanceof Error ? error.message : String(error), error);
    }
  }

  async destroy(providerRef: string): Promise<void> {
    try {
      await this.run(["rm", "--force", "--volumes", providerRef]);
    } catch (error) {
      if (/No such container/i.test(String(error))) return;
      throw error;
    }
  }

  async list(): Promise<LiveProviderInstance[]> {
    const out = await this.run([
      "ps", "--all",
      "--filter", `label=${LABEL}=1`,
      "--filter", `label=${LABEL}.network=${this.config.network}`,
      "--format", `{{.Names}}\t{{.State}}\t{{.Label "${LABEL}.id"}}\t{{.CreatedAt}}`,
    ]);
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [providerRef, state, sandboxId, rawCreatedAt] = line.split("\t");
        const createdAt = parseDockerCreatedAt(rawCreatedAt);
        return {
          providerRef,
          running: state === "running",
          sandboxId: sandboxId || null,
          ...(createdAt ? { createdAt } : {}),
        };
      });
  }

  async isAlive(providerRef: string, endpoint: string | null): Promise<boolean> {
    try {
      const state = (await this.run(["inspect", "--format", "{{.State.Running}}", providerRef])).trim();
      if (state !== "true") {
        const inspectState = await this.run([
          "inspect",
          "--format",
          "status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}}",
          providerRef,
        ]).catch(() => "");
        const tailLogs = await this.run(["logs", "--tail", "25", providerRef]).catch(() => "");
        console.warn("[docker-sandbox] container not running during isAlive", {
          providerRef,
          state,
          inspectState: inspectState.trim(),
          tailLogs: tailLogs.trim().slice(-1500),
        });
        return false;
      }
    } catch {
      return false;
    }
    if (!endpoint) return true;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(3_000)
          : undefined;
      if (await this.probe(endpoint, signal)) return true;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    return false;
  }

  async exec(
    providerRef: string,
    command: string[],
    options: { input?: Buffer; timeoutMs?: number } = {},
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
    const args = ["exec", ...(options.input ? ["--interactive"] : []), providerRef, ...command];
    return this.runBinary(args, { input: options.input, timeoutMs: options.timeoutMs ?? 120_000 });
  }

  /**
   * The password this container was started with. A later change to the
   * control plane's OPENCODE_PASSWORD does not change a running sandbox, so
   * the Gateway has to present the one the process is checking.
   */
  async runtimePassword(providerRef: string): Promise<string | null> {
    const cached = this.passwords.get(providerRef);
    if (cached !== undefined) return cached;
    const password = passwordFromContainerEnv(await this.containerEnvText(providerRef));
    this.passwords.set(providerRef, password);
    return password;
  }

  async bakedEnv(providerRef: string, key: string): Promise<string | null> {
    return envValueFromContainerEnv(await this.containerEnvText(providerRef), key);
  }

  private async containerEnvText(providerRef: string): Promise<string> {
    const cached = this.envText.get(providerRef);
    if (cached !== undefined) return cached;
    const out = await this.run([
      "inspect",
      "--format",
      "{{range .Config.Env}}{{println .}}{{end}}",
      providerRef,
    ]);
    this.envText.set(providerRef, out);
    return out;
  }

  async pause(providerRef: string): Promise<void> {
    // stop frees CPU and memory but keeps the container filesystem.
    await this.run(["stop", "--time", "10", providerRef]);
  }

  async resume(providerRef: string, runtime: RuntimeImage): Promise<ProviderInstance> {
    await this.run(["start", providerRef]);
    const endpoint = await this.endpointFor(providerRef, runtime.port);
    await this.waitHealthy(`${endpoint}${runtime.healthPath}`);
    return { providerRef, endpoint };
  }

  private async ensureNetwork(signal?: AbortSignal): Promise<void> {
    if (this.networkReady) return;
    let options: { icc?: string; isolated?: string } | null = null;
    try {
      const raw = await this.run(
        [
          "network", "inspect", "--format",
          '{"icc":"{{index .Options "com.docker.network.bridge.enable_icc"}}","isolated":"{{index .Labels "innoscale.sandbox.isolated"}}"}',
          this.config.network,
        ],
        signal,
      );
      options = JSON.parse(raw.trim());
    } catch {
      options = null;
    }

    if (this.config.isolation === "required") {
      if (!options || options.icc !== "false" || options.isolated !== "1") {
        throw new SandboxConfigError(
          `Docker network "${this.config.network}" is not an isolated sandbox network. ` +
            "Run apps/api/src/broker/host/sandbox-network.sh as root on the Docker host " +
            "(or set SANDBOX_DOCKER_ISOLATION=off for local tests only).",
        );
      }
    } else if (!options) {
      // Tests / laptops without root: still keep sandboxes from talking to each other.
      await this.run(
        [
          "network", "create",
          "--opt", "com.docker.network.bridge.enable_icc=false",
          "--label", `${LABEL}=1`,
          this.config.network,
        ],
        signal,
      );
    }
    this.networkReady = true;
  }

  private async endpointFor(name: string, port: number, signal?: AbortSignal): Promise<string> {
    if (this.config.endpointMode === "published") {
      const out = (await this.run(["port", name, `${port}/tcp`], signal)).trim().split("\n")[0];
      const match = /:(\d+)$/.exec(out);
      if (!match) throw new Error(`could not read published port for ${name}: "${out}"`);
      return `http://127.0.0.1:${match[1]}`;
    }
    const ip = (
      await this.run(
        ["inspect", "--format", `{{(index .NetworkSettings.Networks "${this.config.network}").IPAddress}}`, name],
        signal,
      )
    ).trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error(`container ${name} has no IP on ${this.config.network}`);
    return `http://${ip}:${port}`;
  }

  private async waitHealthy(url: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw new Error("aborted while waiting for the runtime health check");
      if (await this.probe(url, signal)) return;
      await new Promise((r) => setTimeout(r, this.healthIntervalMs));
    }
  }
}

/**
 * Host path of a bind mount, as seen from inside the control plane.
 * `pathMap` is `{ from: container prefix, to: host prefix }`.
 */
export function controlPlanePathForHost(
  hostPath: string,
  pathMap: ReadonlyArray<{ from: string; to: string }>,
): string | null {
  const normalized = hostPath.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const { from, to } of pathMap) {
    const prefix = to.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return `${from}${normalized.slice(prefix.length)}`;
    }
  }
  return null;
}

/** Let the runtime uid write a local bind-mounted workspace. Missing paths are ignored. */
export async function loosenMountForRuntimeUser(
  hostPath: string,
  pathMap: ReadonlyArray<{ from: string; to: string }>,
): Promise<void> {
  const inside = controlPlanePathForHost(hostPath, pathMap);
  if (!inside) return;
  try {
    await chmod(inside, 0o777);
  } catch {
    // Unit tests and hosts where this process cannot see the mount.
  }
}

/** One `KEY=value` from `docker inspect` env lines. Values may contain `=`. */
export function envValueFromContainerEnv(text: string, key: string): string | null {
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    if (line.slice(0, eq) !== key) continue;
    const value = line.slice(eq + 1);
    return value || null;
  }
  return null;
}

/**
 * The runtime password from `docker inspect` env lines. `OPENCODE_PASSWORD`
 * wins over the legacy name. Values may themselves contain `=`.
 */
export function passwordFromContainerEnv(text: string): string | null {
  let legacy: string | null = null;
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (!value) continue;
    if (key === "OPENCODE_PASSWORD") return value;
    if (key === "OPENCODE_SERVER_PASSWORD") legacy = value;
  }
  return legacy;
}

/** Parse Docker's `{{.CreatedAt}}` (e.g. `2026-12-25 04:30:12 +0000 UTC`) into ISO 8601. */
export function parseDockerCreatedAt(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  // Normalize trailing timezone abbreviation like " UTC" or " CST" after numeric offset.
  const normalized = trimmed.replace(/\s+[A-Z]{2,5}$/, "");
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

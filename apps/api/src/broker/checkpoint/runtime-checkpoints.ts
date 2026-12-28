import crypto from "crypto";
import zlib from "zlib";
import { promisify } from "util";
import { SandboxConfigError } from "../errors";
import type {
  CheckpointContext,
  CheckpointHooks,
  CheckpointTarget,
  LoadedCheckpoint,
  RestoreCheck,
  SandboxProvider,
  SandboxRecord,
} from "../types";
import type { BlobStore } from "./blob-store";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/** Directories that are rebuilt, not restored; listing them would swamp the manifest. */
const SKIPPED_DIRS = [".git", "node_modules", ".venv", "venv", "__pycache__", ".cache", ".mypy_cache", ".pytest_cache"];
const LOCKFILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "requirements.txt", "requirements-dev.txt",
  "poetry.lock", "uv.lock", "Pipfile.lock", "pyproject.toml", "environment.yml", "Cargo.lock", "go.sum",
]);

/** Sandbox 需求 §5.3.1 checkpoint payload. */
export interface CheckpointManifest {
  version: 1;
  checkpointId: string;
  sessionId: string;
  userId: string;
  workspaceId: string;
  sandboxId: string;
  provider: string;
  runtimePin: string | null;
  /** Working directory relative to the workspace root. */
  cwd: string;
  /** Names of explicit env vars only; values (and platform secrets) are never stored. */
  envAllowlist: string[];
  artifactManifest: {
    root: string;
    files: Array<{ path: string; size: number; mtime: number }>;
    truncated: boolean;
  };
  dependencyManifest: {
    lockfiles: Array<{ path: string; sha256: string }>;
    pythonPackages: string[];
  };
  openTasks: string[];
  memoryStoreEtag: string | null;
  runtimeState: { paths: string[]; bytes: number } | null;
  /** Provider-native restore handle (AGS snapshot id); null for Docker. */
  providerState: unknown | null;
  reason: CheckpointContext["reason"];
  createdAt: string;
}

export interface SessionDescription {
  cwd?: string;
  openTasks?: string[];
  memoryStoreEtag?: string | null;
  envAllowlist?: string[];
}

export interface RuntimeCheckpointOptions {
  provider: SandboxProvider;
  blobs: BlobStore;
  /** COS key prefix of the environment (COS_KEY_PREFIX, "agent"). */
  keyPrefix: string;
  /** Absolute paths inside the sandbox holding runtime state (OpenCode SQLite etc.). */
  statePaths: string[];
  workspaceDir?: string;
  /** Control-plane facts the broker does not know (open tasks, L3 etag, cwd). */
  describeSession?: (record: SandboxRecord) => Promise<SessionDescription>;
  maxFiles?: number;
  maxStateBytes?: number;
  now?: () => Date;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._:@-]{1,191}$/;

function segment(name: string, value: string): string {
  if (!SAFE_SEGMENT.test(value) || value === "." || value === "..") {
    throw new SandboxConfigError(`Refusing to build a checkpoint key from ${name} "${value}"`);
  }
  return value;
}

/**
 * L2 checkpoints in object storage:
 *   {prefix}/{userId}/{workspaceId}/runtime/{sessionId}/checkpoints/{id}/manifest.json
 *   {prefix}/{userId}/{workspaceId}/runtime/{sessionId}/checkpoints/{id}/state.tar.gz
 *   {prefix}/{userId}/{workspaceId}/runtime/{sessionId}/latest.json
 * latest.json is written last, so a half-written checkpoint is never picked up.
 */
export class RuntimeCheckpoints implements CheckpointHooks {
  private readonly options: Required<Omit<RuntimeCheckpointOptions, "describeSession">> &
    Pick<RuntimeCheckpointOptions, "describeSession">;

  constructor(options: RuntimeCheckpointOptions) {
    if (!options.provider.exec) {
      throw new SandboxConfigError(`Provider ${options.provider.name} cannot run commands; checkpoints need exec`);
    }
    for (const p of options.statePaths) {
      if (!p.startsWith("/") || p.split("/").includes("..")) {
        throw new SandboxConfigError(`Runtime state path "${p}" must be absolute`);
      }
    }
    this.options = {
      workspaceDir: "/workspace",
      maxFiles: 5000,
      maxStateBytes: 256 * 1024 * 1024,
      now: () => new Date(),
      ...options,
    };
  }

  sessionPrefix(target: CheckpointTarget): string {
    return [
      this.options.keyPrefix.replace(/^\/+|\/+$/g, ""),
      segment("userId", target.userId),
      segment("workspaceId", target.workspaceId),
      "runtime",
      segment("sessionId", target.sessionId),
    ].join("/");
  }

  async checkpoint({ record, reason, providerSnapshot = true }: CheckpointContext): Promise<{ checkpointId: string }> {
    if (!record.providerRef) throw new Error("sandbox has no instance to checkpoint");
    const createdAt = this.options.now();
    const checkpointId = `cp_${createdAt.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}_${crypto.randomBytes(4).toString("hex")}`;
    const base = `${this.sessionPrefix(record)}/checkpoints/${checkpointId}`;

    const files = await this.listFiles(record.providerRef);
    const lockfiles = await this.hashLockfiles(record.providerRef, files.files.map((f) => f.path));
    const pythonPackages = await this.pythonPackages(record.providerRef);
    const state = await this.exportState(record.providerRef);
    // Read the previous handle first. Pause keeps it (the instance disk is the
    // copy that resume uses). A failed snapshot also keeps it, so a full quota
    // does not erase the only restore point — unless it is already gone.
    const previous = await this.usableHandle(await this.latestProviderState(record));
    let providerState: unknown = null;
    let replacedProviderState = false;
    if (!providerSnapshot) {
      providerState = previous;
    } else if (this.options.provider.snapshotState) {
      const created = await this.options.provider.snapshotState(record.providerRef);
      if (created) {
        providerState = created;
        replacedProviderState = true;
      } else {
        providerState = previous;
      }
    }
    const described = (await this.options.describeSession?.(record)) ?? {};

    const manifest: CheckpointManifest = {
      version: 1,
      checkpointId,
      sessionId: record.sessionId,
      userId: record.userId,
      workspaceId: record.workspaceId,
      sandboxId: record.id,
      provider: record.provider,
      runtimePin: record.runtimePin,
      cwd: described.cwd ?? ".",
      envAllowlist: described.envAllowlist ?? [],
      artifactManifest: { root: this.options.workspaceDir, ...files },
      dependencyManifest: { lockfiles, pythonPackages },
      openTasks: described.openTasks ?? [],
      memoryStoreEtag: described.memoryStoreEtag ?? null,
      runtimeState: state ? { paths: state.paths, bytes: state.tar.length } : null,
      providerState,
      reason,
      createdAt: createdAt.toISOString(),
    };

    if (state) await this.options.blobs.put(`${base}/state.tar.gz`, await gzip(state.tar), "application/gzip");
    await this.options.blobs.put(`${base}/manifest.json`, Buffer.from(JSON.stringify(manifest)), "application/json");
    await this.options.blobs.put(
      `${this.sessionPrefix(record)}/latest.json`,
      Buffer.from(JSON.stringify({ checkpointId, createdAt: manifest.createdAt })),
      "application/json",
    );
    // Free the previous AGS snapshot only after latest.json points at the new one.
    if (replacedProviderState && previous && this.options.provider.dropState) {
      await this.options.provider.dropState(previous).catch((error: unknown) => {
        console.warn("[sandbox-broker] could not free a superseded checkpoint's provider state", {
          sessionId: record.sessionId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return { checkpointId };
  }

  /**
   * Free the provider state (AGS snapshot) still held by the session's newest
   * checkpoint. Called once the session is permanently closed; the COS objects
   * are left in place, and `load` degrades to a fresh start if anything ever
   * points at them again (broker §5.3.3).
   */
  async forget(target: CheckpointTarget): Promise<void> {
    if (!this.options.provider.dropState) return;
    const state = await this.latestProviderState(target);
    if (!state) return;
    await this.options.provider.dropState(state);
  }

  /** Provider state of the session's current latest checkpoint; null when there is none or it cannot be read. */
  private async latestProviderState(target: CheckpointTarget): Promise<unknown> {
    try {
      const prefix = this.sessionPrefix(target);
      const latestRaw = await this.options.blobs.get(`${prefix}/latest.json`);
      if (!latestRaw) return null;
      const { checkpointId } = JSON.parse(latestRaw.toString()) as { checkpointId: string };
      const manifestRaw = await this.options.blobs.get(`${prefix}/checkpoints/${segment("checkpointId", checkpointId)}/manifest.json`);
      if (!manifestRaw) return null;
      return (JSON.parse(manifestRaw.toString()) as CheckpointManifest).providerState ?? null;
    } catch {
      return null;
    }
  }

  /**
   * A stored handle, or null when the provider says nothing is left behind it.
   * A handle is dropped when its snapshot is restored from, replaced or evicted
   * for quota; none of that rewrites the manifest that stores it.
   */
  private async usableHandle(state: unknown): Promise<unknown> {
    if (state === null || !this.options.provider.stateAvailable) return state;
    try {
      return (await this.options.provider.stateAvailable(state)) ? state : null;
    } catch (error) {
      // Keeping a handle that may be gone costs one failed restore, which the broker reports.
      console.warn("[sandbox-broker] could not check a stored provider handle", {
        message: error instanceof Error ? error.message : String(error),
      });
      return state;
    }
  }

  async consume(checkpoint: LoadedCheckpoint): Promise<void> {
    const manifest = checkpoint.manifest as CheckpointManifest;
    if (manifest.providerState === null || manifest.providerState === undefined) return;
    const base = `${this.sessionPrefix(manifest)}/checkpoints/${segment("checkpointId", manifest.checkpointId)}`;
    await this.options.blobs.put(
      `${base}/manifest.json`,
      Buffer.from(JSON.stringify({ ...manifest, providerState: null })),
      "application/json",
    );
  }

  async load(target: CheckpointTarget): Promise<LoadedCheckpoint | null> {
    const prefix = this.sessionPrefix(target);
    const latestRaw = await this.options.blobs.get(`${prefix}/latest.json`);
    if (!latestRaw) return null;
    const { checkpointId } = JSON.parse(latestRaw.toString()) as { checkpointId: string };
    const base = `${prefix}/checkpoints/${segment("checkpointId", checkpointId)}`;

    const manifestRaw = await this.options.blobs.get(`${base}/manifest.json`);
    if (!manifestRaw) throw new Error(`checkpoint ${checkpointId} has no manifest`);
    const manifest = JSON.parse(manifestRaw.toString()) as CheckpointManifest;
    if (manifest.sessionId !== target.sessionId || manifest.userId !== target.userId) {
      throw new Error(`checkpoint ${checkpointId} belongs to another session`);
    }

    let state: Buffer | null = null;
    if (manifest.runtimeState) {
      const packed = await this.options.blobs.get(`${base}/state.tar.gz`);
      if (!packed) throw new Error(`checkpoint ${checkpointId} is missing its runtime state archive`);
      state = await gunzip(packed);
    }
    return { checkpointId, state, manifest, providerState: (manifest as CheckpointManifest).providerState ?? null };
  }

  async verify({ record, checkpoint }: { record: SandboxRecord; checkpoint: LoadedCheckpoint }): Promise<RestoreCheck> {
    const manifest = checkpoint.manifest as CheckpointManifest;
    if (!record.providerRef) return { ok: false, notes: ["The new sandbox has no instance"] };
    const notes: string[] = [];

    const wanted = manifest.artifactManifest.files.map((f) => f.path);
    const missing = await this.missingPaths(record.providerRef, this.options.workspaceDir, wanted);
    if (missing.length) {
      const sample = missing.slice(0, 5).join(", ");
      notes.push(`${missing.length} workspace file(s) from the checkpoint are missing (${sample}${missing.length > 5 ? ", …" : ""})`);
    }
    if (manifest.runtimeState) {
      const missingState = await this.missingPaths(record.providerRef, "/", manifest.runtimeState.paths.map((p) => p.replace(/^\//, "")));
      if (missingState.length) notes.push(`Runtime state was not restored: ${missingState.map((p) => `/${p}`).join(", ")}`);
    }
    return { ok: notes.length === 0, notes };
  }

  /* ----------------------------------------------------------------- */

  private async exec(providerRef: string, script: string, args: string[] = [], input?: Buffer, timeoutMs = 60_000) {
    const result = await this.options.provider.exec!(providerRef, ["sh", "-c", script, "sh", ...args], { input, timeoutMs });
    return result;
  }

  private async listFiles(providerRef: string) {
    const prune = SKIPPED_DIRS.map((d) => `-name '${d}'`).join(" -o ");
    const script = `
cd "$1" || exit 3
find . \\( ${prune} \\) -prune -o -type f -print 2>/dev/null | head -n "$2" | sed 's|^\\./||' | tr '\\n' '\\0' | xargs -0 -r stat -c '%s %Y %n'
`;
    const result = await this.exec(providerRef, script, [this.options.workspaceDir, String(this.options.maxFiles + 1)]);
    if (result.exitCode === 3) throw new Error(`workspace ${this.options.workspaceDir} is not present in the sandbox`);
    const files: Array<{ path: string; size: number; mtime: number }> = [];
    for (const line of result.stdout.toString().split("\n")) {
      const match = /^(\d+) (\d+) (.+)$/.exec(line);
      if (match) files.push({ size: Number(match[1]), mtime: Number(match[2]), path: match[3] });
    }
    const truncated = files.length > this.options.maxFiles;
    return { files: truncated ? files.slice(0, this.options.maxFiles) : files, truncated };
  }

  private async hashLockfiles(providerRef: string, paths: string[]) {
    const locks = paths.filter((p) => LOCKFILES.has(p.split("/").pop() ?? "")).slice(0, 50);
    if (!locks.length) return [];
    const result = await this.exec(
      providerRef,
      'cd "$1" && shift && sha256sum -- "$@" 2>/dev/null',
      [this.options.workspaceDir, ...locks],
    );
    return result.stdout
      .toString()
      .split("\n")
      .map((line) => /^([0-9a-f]{64}) [ *]?(.+)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ path: m[2], sha256: m[1] }));
  }

  private async pythonPackages(providerRef: string): Promise<string[]> {
    try {
      const result = await this.exec(
        providerRef,
        "command -v pip >/dev/null 2>&1 || exit 0; timeout 20 pip freeze 2>/dev/null | head -n 500",
        [],
        undefined,
        30_000,
      );
      return result.stdout.toString().split("\n").map((l) => l.trim()).filter(Boolean);
    } catch {
      return []; // best effort: never fail a checkpoint over package listing
    }
  }

  private async exportState(providerRef: string): Promise<{ tar: Buffer; paths: string[] } | null> {
    if (!this.options.statePaths.length) return null;
    const relative = this.options.statePaths.map((p) => p.replace(/^\/+/, ""));
    const listed = await this.exec(providerRef, 'cd / && for p in "$@"; do [ -e "$p" ] && printf "%s\\n" "$p"; done; exit 0', relative);
    const present = listed.stdout.toString().split("\n").filter(Boolean);
    if (!present.length) return null;

    const result = await this.exec(providerRef, 'cd / && tar -cf - "$@"', present, undefined, 120_000);
    if (result.exitCode !== 0) throw new Error(`exporting runtime state failed: ${result.stderr.trim().slice(0, 300)}`);
    if (result.stdout.length > this.options.maxStateBytes) {
      throw new Error(`runtime state is ${result.stdout.length} bytes, above the ${this.options.maxStateBytes}-byte limit`);
    }
    return { tar: result.stdout, paths: present.map((p) => `/${p}`) };
  }

  private async missingPaths(providerRef: string, root: string, paths: string[]): Promise<string[]> {
    if (!paths.length) return [];
    const result = await this.exec(
      providerRef,
      'cd "$1" || exit 3; shift; for p in "$@"; do [ -e "$p" ] || printf "%s\\n" "$p"; done; exit 0',
      [root, ...paths],
    );
    if (result.exitCode === 3) return paths;
    return result.stdout.toString().split("\n").filter(Boolean);
  }
}

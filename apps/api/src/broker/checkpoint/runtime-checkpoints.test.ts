import zlib from "zlib";
import { describe, expect, it, vi } from "vitest";
import { readBrokerConfig } from "../config";
import { SandboxConfigError } from "../errors";
import { createCheckpoints } from "../index";
import { FakeSandboxProvider } from "../providers/fake";
import type { SandboxRecord } from "../types";
import { MemoryBlobStore } from "./blob-store";
import { RuntimeCheckpoints, type CheckpointManifest } from "./runtime-checkpoints";

const record: SandboxRecord = {
  id: "sbx_1", userId: "u1", workspaceId: "w1", sessionId: "s1", controlPlane: "prod",
  provider: "docker", providerRef: "ref-1",
  tier: "general", cpu: 4, memoryMiB: 8192, diskGiB: 10, runtimePin: "v1", endpoint: "http://x:4096",
  status: "bound", statusDetail: null, lastCheckpointId: null, lastCheckpointAt: null,
  lastActiveAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  readyAt: "2026-12-01T00:00:00.000Z", releasedAt: null, releaseReason: null,
};

/** Fake sandbox shell: answers the scripts RuntimeCheckpoints sends. */
function sandboxShell(opts: { files?: string; missing?: string[]; stateTar?: Buffer } = {}) {
  const exec = vi.fn(async (_ref: string, command: string[]) => {
    const script = command[2];
    const out = (s: string | Buffer) => ({ stdout: Buffer.from(s), stderr: "", exitCode: 0 });
    if (script.includes("xargs -0 -r stat")) return out(opts.files ?? "12 1700000000 src/main.py\n30 1700000001 package-lock.json\n");
    if (script.includes("sha256sum")) return out(`${"a".repeat(64)}  package-lock.json\n`);
    if (script.includes("pip freeze")) return out("numpy==2.1.0\n");
    if (script.includes('[ -e "$p" ] && printf')) return out(opts.stateTar ? "root/.local/share/opencode\n" : "");
    if (script.includes("tar -cf -")) return out(opts.stateTar ?? "");
    if (script.includes('for p in "$@"')) return out((opts.missing ?? []).map((m) => `${m}\n`).join(""));
    throw new Error(`unexpected script ${script}`);
  });
  const provider = new FakeSandboxProvider();
  provider.exec = exec;
  return { provider, exec };
}

describe("RuntimeCheckpoints", () => {
  it("writes state, manifest, then latest.json under the session prefix", async () => {
    const { provider } = sandboxShell({ stateTar: Buffer.from("TAR") });
    const blobs = new MemoryBlobStore();
    const put = vi.spyOn(blobs, "put");
    const cps = new RuntimeCheckpoints({
      provider, blobs, keyPrefix: "agent", statePaths: ["/root/.local/share/opencode"],
      describeSession: async () => ({ openTasks: ["finish the plot"], memoryStoreEtag: '"e1"' }),
    });

    const { checkpointId } = await cps.checkpoint({ record, reason: "pre_reclaim" });

    const base = `agent/u1/w1/runtime/s1/checkpoints/${checkpointId}`;
    expect(put.mock.calls.map((c) => c[0])).toEqual([`${base}/state.tar.gz`, `${base}/manifest.json`, "agent/u1/w1/runtime/s1/latest.json"]);
    const manifest = JSON.parse(blobs.objects.get(`${base}/manifest.json`)!.body.toString()) as CheckpointManifest;
    expect(manifest).toMatchObject({
      sessionId: "s1", userId: "u1", sandboxId: "sbx_1", runtimePin: "v1", reason: "pre_reclaim",
      openTasks: ["finish the plot"], memoryStoreEtag: '"e1"',
      artifactManifest: { root: "/workspace", truncated: false, files: [{ path: "src/main.py", size: 12, mtime: 1700000000 }, expect.anything()] },
      dependencyManifest: { lockfiles: [{ path: "package-lock.json", sha256: "a".repeat(64) }], pythonPackages: ["numpy==2.1.0"] },
      runtimeState: { paths: ["/root/.local/share/opencode"], bytes: 3 },
    });
    expect(zlib.gunzipSync(blobs.objects.get(`${base}/state.tar.gz`)!.body).toString()).toBe("TAR");
  });

  it("frees the provider state of the checkpoint a new one replaces", async () => {
    const { provider } = sandboxShell();
    let n = 0;
    provider.snapshotState = vi.fn(async () => ({ kind: "ags-snapshot", snapshotId: `snap-${++n}` }));
    const dropState = vi.fn(async () => {});
    provider.dropState = dropState;
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });

    await cps.checkpoint({ record, reason: "pre_reclaim" });
    expect(dropState).not.toHaveBeenCalled();
    await cps.checkpoint({ record, reason: "pre_reclaim" });
    expect(dropState).toHaveBeenCalledExactlyOnceWith({ kind: "ags-snapshot", snapshotId: "snap-1" });
    expect((await cps.load(record))?.providerState).toEqual({ kind: "ags-snapshot", snapshotId: "snap-2" });
  });

  it("keeps the previous provider snapshot when a new one cannot be taken", async () => {
    const { provider } = sandboxShell();
    provider.snapshotState = vi.fn()
      .mockResolvedValueOnce({ kind: "ags-snapshot", snapshotId: "snap-1" })
      .mockResolvedValueOnce(null);
    const dropState = vi.fn(async () => {});
    provider.dropState = dropState;
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });

    await cps.checkpoint({ record, reason: "pre_reclaim" });
    dropState.mockClear();
    await cps.checkpoint({ record, reason: "pre_reclaim" });

    expect(dropState).not.toHaveBeenCalled();
    expect((await cps.load(record))?.providerState).toEqual({ kind: "ags-snapshot", snapshotId: "snap-1" });
  });

  it("does not take a provider snapshot while pausing and keeps the previous handle", async () => {
    const { provider } = sandboxShell();
    provider.snapshotState = vi.fn(async () => ({ kind: "ags-snapshot", snapshotId: "snap-1" }));
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });

    await cps.checkpoint({ record, reason: "pre_reclaim" });
    (provider.snapshotState as ReturnType<typeof vi.fn>).mockClear();
    await cps.checkpoint({ record, reason: "pre_reclaim", providerSnapshot: false });

    expect(provider.snapshotState).not.toHaveBeenCalled();
    expect((await cps.load(record))?.providerState).toEqual({ kind: "ags-snapshot", snapshotId: "snap-1" });
  });

  it("frees the newest checkpoint's provider state when the session is forgotten", async () => {
    const { provider } = sandboxShell();
    provider.snapshotState = vi.fn(async () => ({ kind: "ags-snapshot", snapshotId: "snap-last" }));
    const dropState = vi.fn(async () => {});
    provider.dropState = dropState;
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });

    await cps.checkpoint({ record, reason: "pre_reclaim" });
    await cps.forget(record);
    expect(dropState).toHaveBeenCalledExactlyOnceWith({ kind: "ags-snapshot", snapshotId: "snap-last" });
  });

  it("forgetting a session that never checkpointed frees nothing", async () => {
    const { provider } = sandboxShell();
    const dropState = vi.fn(async () => {});
    provider.dropState = dropState;
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });

    await cps.forget(record);
    expect(dropState).not.toHaveBeenCalled();
  });

  it("keeps the new checkpoint when freeing the old provider state fails", async () => {
    const { provider } = sandboxShell();
    let n = 0;
    provider.snapshotState = vi.fn(async () => ({ kind: "ags-snapshot", snapshotId: `snap-${++n}` }));
    provider.dropState = vi.fn(async () => { throw new Error("ResourceNotFound"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });

    await cps.checkpoint({ record, reason: "pre_reclaim" });
    const { checkpointId } = await cps.checkpoint({ record, reason: "pre_reclaim" });
    expect((await cps.load(record))?.checkpointId).toBe(checkpointId);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("loads the latest checkpoint with its state unpacked", async () => {
    const { provider } = sandboxShell({ stateTar: Buffer.from("TAR") });
    const blobs = new MemoryBlobStore();
    const cps = new RuntimeCheckpoints({ provider, blobs, keyPrefix: "agent", statePaths: ["/state"] });
    expect(await cps.load(record)).toBeNull();

    const { checkpointId } = await cps.checkpoint({ record, reason: "user" });
    const loaded = await cps.load(record);
    expect(loaded).toMatchObject({ checkpointId, state: Buffer.from("TAR") });
  });

  it("refuses a checkpoint whose manifest belongs to another session or lost its state", async () => {
    const { provider } = sandboxShell({ stateTar: Buffer.from("TAR") });
    const blobs = new MemoryBlobStore();
    const cps = new RuntimeCheckpoints({ provider, blobs, keyPrefix: "agent", statePaths: ["/state"] });
    const { checkpointId } = await cps.checkpoint({ record, reason: "user" });
    const base = `agent/u1/w1/runtime/s1/checkpoints/${checkpointId}`;

    blobs.objects.delete(`${base}/state.tar.gz`);
    await expect(cps.load(record)).rejects.toThrow(/missing its runtime state archive/);

    const manifest = JSON.parse(blobs.objects.get(`${base}/manifest.json`)!.body.toString());
    await blobs.put(`${base}/manifest.json`, Buffer.from(JSON.stringify({ ...manifest, userId: "u2" })), "application/json");
    await expect(cps.load(record)).rejects.toThrow(/belongs to another session/);
  });

  it("reports missing workspace files on verify", async () => {
    const { provider } = sandboxShell({ missing: ["src/main.py"] });
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });
    const { checkpointId } = await cps.checkpoint({ record, reason: "user" });
    const loaded = (await cps.load(record))!;
    expect(loaded.checkpointId).toBe(checkpointId);

    const check = await cps.verify({ record, checkpoint: loaded });
    expect(check.ok).toBe(false);
    expect(check.notes[0]).toMatch(/1 workspace file\(s\) from the checkpoint are missing \(src\/main.py\)/);
  });

  it("refuses unsafe key segments and relative state paths", async () => {
    const { provider } = sandboxShell();
    const cps = new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] });
    await expect(cps.checkpoint({ record: { ...record, sessionId: "../u2" }, reason: "user" })).rejects.toBeInstanceOf(SandboxConfigError);
    expect(() => new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: ["state"] })).toThrow(SandboxConfigError);
  });

  it("needs a provider that can run commands", () => {
    const provider = new FakeSandboxProvider();
    expect(() => new RuntimeCheckpoints({ provider, blobs: new MemoryBlobStore(), keyPrefix: "agent", statePaths: [] })).toThrow(/cannot run commands/);
  });
});

describe("createCheckpoints", () => {
  const base = { SANDBOX_MODE: "remote", SANDBOX_PROVIDER: "docker", SANDBOX_DOCKER_ALLOWED: "true", SANDBOX_RUNTIME_IMAGE: "x" };
  const cos = { COS_BUCKET: "b", COS_REGION: "ap-shanghai", COS_SECRET_ID: "i", COS_SECRET_KEY: "k" };
  const { provider } = sandboxShell();

  it("uses COS when configured, skips otherwise, and fails when required but missing", () => {
    expect(createCheckpoints(readBrokerConfig(base), provider, { ...base, ...cos })).toBeInstanceOf(RuntimeCheckpoints);
    expect(createCheckpoints(readBrokerConfig(base), provider, base)).toBeUndefined();
    expect(createCheckpoints(readBrokerConfig({ ...base, SANDBOX_CHECKPOINTS: "off" }), provider, { ...base, ...cos })).toBeUndefined();
    expect(() => createCheckpoints(readBrokerConfig({ ...base, SANDBOX_CHECKPOINTS: "cos" }), provider, base)).toThrow(SandboxConfigError);
  });
});

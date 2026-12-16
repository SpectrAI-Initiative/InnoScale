/**
 * End-to-end check of the broker against a real Docker daemon and MySQL.
 * Opt-in: SANDBOX_DOCKER_E2E=1 TEST_DATABASE_URL=mysql://…/…test… npx vitest run apps/api/src/broker/providers/docker.e2e.test.ts
 * A busybox HTTP server stands in for the OpenCode runtime image.
 */
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import mysql from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SandboxBroker } from "../broker";
import { MemoryBlobStore } from "../checkpoint/blob-store";
import { RuntimeCheckpoints } from "../checkpoint/runtime-checkpoints";
import { readBrokerConfig } from "../config";
import { SandboxQuotaExceededError } from "../errors";
import { MysqlSandboxStore } from "../mysql-store";
import type { EnsureResult } from "../types";
import { DockerSandboxProvider } from "./docker";

const TEST_URL = process.env.TEST_DATABASE_URL?.trim();
const enabled = process.env.SANDBOX_DOCKER_E2E === "1" && !!TEST_URL;
const IMAGE = process.env.SANDBOX_DOCKER_E2E_IMAGE ?? "busybox:1.36";

const docker = (...args: string[]) => execFileSync("docker", args).toString().trim();
const sandboxContainers = () => docker("ps", "-aq", "--filter", "label=innoscale.sandbox=1").split("\n").filter(Boolean);
const get = async (url: string) => {
  const response = await fetch(url);
  return { status: response.status, text: (await response.text()).trim() };
};

describe.skipIf(!enabled)("DockerSandboxProvider end-to-end (real Docker + MySQL)", () => {
  let root: string;
  let pool: mysql.Pool;
  let broker: SandboxBroker;
  let config: ReturnType<typeof readBrokerConfig>;
  let s1: EnsureResult;
  let s2: EnsureResult;
  const req = (userId: string, sessionId: string, project: string) => ({
    userId,
    sessionId,
    workspaceId: project,
    workspacePath: `/research/${userId}/${project}`,
  });

  beforeAll(async () => {
    expect(sandboxContainers()).toEqual([]); // do not run next to someone else's sandboxes
    // Pull only when missing: a registry hiccup should not fail a run whose image is cached.
    try {
      docker("image", "inspect", IMAGE);
    } catch {
      docker("pull", "-q", IMAGE);
    }

    root = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-sbx-e2e-"));
    for (const dir of ["u1/projA", "u1/projB", "u2/projC"]) fs.mkdirSync(path.join(root, "research", dir), { recursive: true });
    fs.writeFileSync(path.join(root, "research/u1/projA/a.txt"), "u1 file A\n");
    fs.writeFileSync(path.join(root, "research/u2/projC/c.txt"), "u2 secret\n");
    fs.chmodSync(root, 0o755);

    const url = new URL(TEST_URL!);
    const dbName = `${url.pathname.slice(1)}_sandbox_e2e`;
    if (!/test/i.test(dbName)) throw new Error("test database name must contain 'test'");
    const admin = await mysql.createConnection({ host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
    await admin.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await admin.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4`);
    await admin.end();
    url.pathname = `/${dbName}`;
    pool = mysql.createPool({ uri: url.toString(), connectionLimit: 5 });
    await migrate(drizzle(pool), { migrationsFolder: path.resolve(__dirname, "../../../../../drizzle") });

    config = readBrokerConfig({
      SANDBOX_MODE: "remote",
      SANDBOX_PROVIDER: "docker",
      SANDBOX_DOCKER_ALLOWED: "true",
      SANDBOX_RUNTIME_IMAGE: IMAGE,
      SANDBOX_RUNTIME_PIN: "e2e-stand-in",
      SANDBOX_RUNTIME_COMMAND: "httpd -f -p 4096 -h /workspace",
      SANDBOX_DOCKER_NETWORK: process.env.SANDBOX_DOCKER_NETWORK ?? "innoscale-sandbox-e2e",
      SANDBOX_DOCKER_ENDPOINT: process.env.SANDBOX_DOCKER_ENDPOINT ?? (process.platform === "win32" ? "published" : "network"),
      SANDBOX_DOCKER_ISOLATION: process.env.SANDBOX_DOCKER_ISOLATION ?? "off",
      SANDBOX_DOCKER_PATH_MAP: `/research=${root}/research`,
      SANDBOX_CREATE_TIMEOUT_SEC: "60",
    });
    broker = new SandboxBroker({
      config,
      store: new MysqlSandboxStore(pool),
      provider: new DockerSandboxProvider({ config: config.docker }),
      logger: { info() {}, warn() {}, error() {} },
    });
  }, 180_000);

  afterAll(async () => {
    for (const id of sandboxContainers()) docker("rm", "-f", id);
    try {
      if (!process.env.SANDBOX_DOCKER_NETWORK) docker("network", "rm", "innoscale-sandbox-e2e");
    } catch {
      // already gone
    }
    await pool?.end();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("starts a limited container with only the session's workspace mounted", async () => {
    s1 = await broker.ensure(req("u1", "s1", "projA"));
    const name = `innoscale-${s1.sandboxId}`;
    expect(s1.status).toBe("bound");
    expect(docker("inspect", "-f", "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.Init}}", name)).toBe("4000000000 8589934592 true");
    const mounts = JSON.parse(docker("inspect", "-f", "{{json .Mounts}}", name));
    expect(mounts).toHaveLength(1);
    if (process.platform === "win32") {
      expect(mounts[0]).toMatchObject({ Destination: "/workspace" });
      expect(String(mounts[0].Source).replace(/\\/g, "/")).toMatch(/\/research\/u1\/projA$/);
    } else {
      expect(mounts[0]).toMatchObject({ Source: `${root}/research/u1/projA`, Destination: "/workspace" });
    }
    expect((await get(`${s1.endpoint}/a.txt`)).text).toBe("u1 file A");
    expect(docker("exec", name, "ls", "/workspace")).toBe("a.txt");
  }, 120_000);

  it("reuses the session's sandbox and rejects a third only when both are busy", async () => {
    expect(await broker.ensure(req("u1", "s1", "projA"))).toMatchObject({ sandboxId: s1.sandboxId, reused: true });
    s2 = await broker.ensure(req("u1", "s2", "projB"));
    await broker.markBusy("s1");
    await broker.markBusy("s2");
    await expect(broker.ensure(req("u1", "s3", "projA"))).rejects.toBeInstanceOf(SandboxQuotaExceededError);
    await broker.markIdle("s1");
    await broker.markIdle("s2");
    expect(sandboxContainers()).toHaveLength(2);
    const other = await broker.ensure(req("u2", "s9", "projC"));
    expect((await get(`${other.endpoint}/c.txt`)).text).toBe("u2 secret");
    // Sandboxes cannot reach each other over the network (icc off).
    const otherIp = docker(
      "inspect",
      "-f",
      `{{(index .NetworkSettings.Networks "${config.docker.network}").IPAddress}}`,
      `innoscale-${other.sandboxId}`,
    );
    expect(otherIp).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
    expect(() =>
      docker("exec", `innoscale-${s1.sandboxId}`, "wget", "-q", "-T", "3", "-O", "-", `http://${otherIp}:4096/c.txt`),
    ).toThrow();
  }, 120_000);

  it("replaces a runtime that was killed instead of returning its endpoint", async () => {
    docker("kill", `innoscale-${s1.sandboxId}`);
    const replaced = await broker.ensure(req("u1", "s1", "projA"));
    expect(replaced.sandboxId).not.toBe(s1.sandboxId);
    expect((await get(`${replaced.endpoint}/a.txt`)).status).toBe(200);
  }, 120_000);

  it("pauses to free a slot and resumes the same sandbox", async () => {
    await broker.pause({ sessionId: "s2", reason: "idle_ttl" });
    expect(docker("inspect", "-f", "{{.State.Running}}", `innoscale-${s2.sandboxId}`)).toBe("false");
    await broker.ensure(req("u1", "s3", "projA"));
    await broker.release({ sessionId: "s3", reason: "user" });
    expect(await broker.ensure(req("u1", "s2", "projB"))).toMatchObject({ sandboxId: s2.sandboxId, runtimeStatus: "resumed" });
  }, 120_000);

  it("destroys orphans and leaves no containers after release", async () => {
    docker("run", "-d", "--name", "innoscale-e2e-stray", "--label", "innoscale.sandbox=1", IMAGE, "sleep", "600");
    expect((await broker.reconcile()).orphansDestroyed).toContain("innoscale-e2e-stray");
    for (const session of ["s1", "s2", "s9"]) await broker.release({ sessionId: session, reason: "user" });
    expect(sandboxContainers()).toEqual([]);
    const metering = await broker.metering({});
    expect(metering.map((m) => m.userId).sort()).toEqual(["u1", "u2"]);
  }, 120_000);

  it("checkpoints on release and restores runtime state into the next sandbox (L2)", async () => {
    const provider = new DockerSandboxProvider({ config: config.docker });
    const blobs = new MemoryBlobStore();
    const withCheckpoints = new SandboxBroker({
      config,
      store: new MysqlSandboxStore(pool),
      provider,
      checkpoints: new RuntimeCheckpoints({ provider, blobs, keyPrefix: "agent", statePaths: ["/state"] }),
      logger: { info() {}, warn() {}, error() {} },
    });
    const session = req("u3", "cp-s1", "projA");
    fs.mkdirSync(path.join(root, "research/u3/projA/src"), { recursive: true });
    fs.writeFileSync(path.join(root, "research/u3/projA/src/main.py"), "print(1)\n");
    fs.writeFileSync(path.join(root, "research/u3/projA/requirements.txt"), "numpy\n");
    fs.chmodSync(path.join(root, "research/u3"), 0o777);

    const first = await withCheckpoints.ensure(session);
    expect(first.runtimeStatus).toBe("fresh");
    docker("exec", `innoscale-${first.sandboxId}`, "sh", "-c", "mkdir -p /state && echo 'turn 7 of the plan' > /state/db.sqlite");

    const released = await withCheckpoints.release({ sessionId: "cp-s1", reason: "idle_ttl" });
    expect(released.checkpointId).toMatch(/^cp_/);
    const manifestKey = [...blobs.objects.keys()].find((k) => k.endsWith("manifest.json"))!;
    expect(manifestKey).toBe(`agent/u3/projA/runtime/cp-s1/checkpoints/${released.checkpointId}/manifest.json`);
    const manifest = JSON.parse(blobs.objects.get(manifestKey)!.body.toString());
    expect(manifest.artifactManifest.files.map((f: { path: string }) => f.path).sort()).toEqual(["requirements.txt", "src/main.py"]);
    expect(manifest.dependencyManifest.lockfiles[0].path).toBe("requirements.txt");
    expect(manifest.runtimeState.paths).toEqual(["/state"]);

    // New sandbox for the same session: state is back before the runtime starts.
    const second = await withCheckpoints.ensure(session);
    expect(second).toMatchObject({ runtimeStatus: "restored", checkpointId: released.checkpointId, restoreNotes: [] });
    expect(second.sandboxId).not.toBe(first.sandboxId);
    expect(docker("exec", `innoscale-${second.sandboxId}`, "cat", "/state/db.sqlite")).toBe("turn 7 of the plan");

    // A workspace file vanished between checkpoint and restore: usable but degraded.
    await withCheckpoints.release({ sessionId: "cp-s1", reason: "user" });
    fs.rmSync(path.join(root, "research/u3/projA/src/main.py"));
    const third = await withCheckpoints.ensure(session);
    expect(third.status).toBe("bound");
    expect(third.runtimeStatus).toBe("degraded");
    expect(third.restoreNotes.join(" ")).toMatch(/src\/main.py/);
    await withCheckpoints.release({ sessionId: "cp-s1", reason: "user" });
    expect(sandboxContainers()).toEqual([]);
  }, 180_000);
});

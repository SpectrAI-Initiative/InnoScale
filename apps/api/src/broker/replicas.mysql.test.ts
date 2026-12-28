import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql, { type Pool } from "mysql2/promise";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { describeMysql, setUpTestDatabase, SETUP_TIMEOUT_MS } from "@/lib/db/test-mysql";
import { MysqlAgentSessionDirectory } from "@/lib/storage/mysql-agent-sessions";
import { SandboxBroker } from "./broker";
import { readBrokerConfig } from "./config";
import { MysqlSandboxStore } from "./mysql-store";
import { FakeSandboxProvider } from "./providers/fake";

describeMysql("independent API connection pools", () => {
  let pools: Pool[] = [];
  beforeAll(async () => {
    process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.."));
    await setUpTestDatabase("broker_replicas");
    pools = [mysql.createPool(process.env.DATABASE_URL!), mysql.createPool(process.env.DATABASE_URL!)];
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    await (await import("@/lib/db")).closeDb();
  });

  it("serializes create, rename and delete on the same directory and filters by owner", async () => {
    const [a, b] = pools.map((pool) => new MysqlAgentSessionDirectory(pool));
    const now = new Date().toISOString();
    const ownerUserId = "alice";
    const workspaceId = "ws1";
    const create = (directory: MysqlAgentSessionDirectory, id: string) =>
      directory.withWorkspaceLock(ownerUserId, workspaceId, async () => {
        const current = await directory.listSessions(ownerUserId, workspaceId);
        await directory.insertSession({
          ownerUserId, workspaceId, id, name: id, messageCount: 0, hasCosBody: false,
          sortOrder: current.length, createdAt: now, updatedAt: now,
        });
      });
    await create(a, "first");
    await create(b, "remove");
    const ids = Array.from({ length: 5 }, (_, i) => "s" + i);
    await Promise.all([
      ...ids.map((id, i) => create(i % 2 ? a : b, id)),
      a.withWorkspaceLock(ownerUserId, workspaceId, () => a.updateSession(ownerUserId, workspaceId, "first", { name: "renamed" })),
      b.withWorkspaceLock(ownerUserId, workspaceId, () => b.deleteSession(ownerUserId, workspaceId, "remove")),
    ]);
    expect((await b.listSessions(ownerUserId, workspaceId)).map((row) => row.name).sort()).toEqual(["renamed", ...ids]);
    expect((await a.getSessionNamesByIds("bob", ids)).size).toBe(0);
  });

  it("makes shutdown visible to the other replica, and reconciles only once with orphan grace", async () => {
    const config = readBrokerConfig({
      SANDBOX_MODE: "remote", SANDBOX_PROVIDER: "docker", SANDBOX_DOCKER_ALLOWED: "true",
      SANDBOX_RUNTIME_IMAGE: "innoscale-opencode-runtime:test",
    });
    const provider = new FakeSandboxProvider();
    const [a, b] = pools.map((pool) => new SandboxBroker({
      config, provider, store: new MysqlSandboxStore(pool, "test"),
    }));
    const { sandboxId } = await a.ensure({
      userId: "alice", workspaceId: "ws1", sessionId: "s1", workspacePath: "/research/alice",
    });
    const pause = provider.pause!.bind(provider);
    provider.pause = async (ref) => {
      expect((await b.hostOf("s1"))?.status).toBe("pausing");
      await expect(b.release({ sandboxId, reason: "user" })).rejects.toMatchObject({ code: "sandbox_busy" });
      await pause(ref);
    };
    await a.pause({ sandboxId, reason: "user" });
    expect((await b.hostOf("s1"))?.status).toBe("paused");
    const original = provider.list.bind(provider);
    const list = vi.spyOn(provider, "list").mockImplementationOnce(async () => {
      expect(await b.reconcile()).toEqual({ orphansDestroyed: [], markedFailed: [] });
      return [
        ...(await original()),
        { providerRef: "fresh", sandboxId: "other", running: true, createdAt: new Date().toISOString() },
      ];
    });
    expect(await a.reconcile()).toEqual({ orphansDestroyed: [], markedFailed: [] });
    expect(list).toHaveBeenCalledTimes(1);
  });
});

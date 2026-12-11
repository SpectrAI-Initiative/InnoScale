import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SETUP_TIMEOUT_MS, describeMysql, setUpTestDatabase } from "@/lib/db/test-mysql";
import type { RuntimeSessionStore, RuntimeSessionValues } from "./runtime-sessions";

/**
 * The mapping table against a real MySQL: one binding per product session,
 * the bind-or-refresh write, and the compare-and-swap on the session id list.
 * Runs only when TEST_DATABASE_URL is set (see src/lib/db/test-mysql.ts).
 */
describeMysql("runtime session store (MySQL)", () => {
  let store: RuntimeSessionStore;

  beforeAll(async () => {
    // The migration runner reads ./drizzle from the working directory, as the app does.
    process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."));
    await setUpTestDatabase("api_runtime_sessions");
    store = (await import("./runtime-sessions")).mysqlRuntimeSessions;
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    const { closeDb } = await import("@/lib/db");
    await closeDb();
  });

  const values: RuntimeSessionValues = {
    productSessionId: "ses_product",
    workspaceId: "ws-1",
    ownerUserId: "user-a",
    runtime: "opencode",
    directory: "/research/users/user-a/workspace",
    sandboxId: "static-sidecar",
    runtimePin: "2.4.3",
  };

  it("keeps one binding per product session and refreshes the workspace fields on rebind", async () => {
    const first = await store.bind(values);
    expect(first).toMatchObject({
      ...values,
      opencodeSessionIds: [],
      l2CheckpointKey: null,
      state: "pending",
    });

    const again = await store.bind({
      ...values,
      ownerUserId: "user-b",
      directory: "/research/users/user-b/workspace",
    });

    expect(again.id).toBe(first.id);
    expect(again).toMatchObject({
      ownerUserId: "user-b",
      directory: "/research/users/user-b/workspace",
      state: "pending",
    });
    expect(await store.findByProductSessionId("ses_product")).toMatchObject({ id: first.id });
    expect(await store.findByProductSessionId("ses_unknown")).toBeNull();
  });

  it("records and removes runtime sessions, merging changes made at the same time", async () => {
    const { id } = await store.bind({ ...values, productSessionId: "ses_ids" });

    const [afterA, afterB] = await Promise.all([
      store.updateSessionIds(id, (ids) => [...ids, "ses_a"]),
      store.updateSessionIds(id, (ids) => [...ids, "ses_b"]),
    ]);

    // Each call returns the list as its own write left it; the later write wins the row.
    expect(afterA.opencodeSessionIds).toContain("ses_a");
    expect(afterB.opencodeSessionIds).toContain("ses_b");
    expect(afterA.state).toBe("ready");
    const stored = await store.findByProductSessionId("ses_ids");
    expect([...stored!.opencodeSessionIds].sort()).toEqual(["ses_a", "ses_b"]);

    const removed = await store.updateSessionIds(id, (ids) => ids.filter((item) => item !== "ses_a"));
    expect(removed.opencodeSessionIds).toEqual(["ses_b"]);

    // A set-like add of a present id changes nothing and writes nothing new.
    const unchanged = await store.updateSessionIds(id, (ids) =>
      ids.includes("ses_b") ? ids : [...ids, "ses_b"],
    );
    expect(unchanged.opencodeSessionIds).toEqual(["ses_b"]);

    const empty = await store.updateSessionIds(id, () => []);
    expect(empty).toMatchObject({ opencodeSessionIds: [], state: "pending" });
  });

  it("merges six changes made at the same time without losing or duplicating one", async () => {
    const { id } = await store.bind({ ...values, productSessionId: "ses_many" });

    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        store.updateSessionIds(id, (ids) => [...ids, `ses_${index}`]),
      ),
    );

    const stored = await store.findByProductSessionId("ses_many");
    expect([...stored!.opencodeSessionIds].sort()).toEqual(
      Array.from({ length: 6 }, (_, index) => `ses_${index}`),
    );
  });

  it("refuses to change a binding that does not exist", async () => {
    await expect(
      store.updateSessionIds("row_missing", (ids) => [...ids, "ses_x"]),
    ).rejects.toThrow(/does not exist/);
  });

  it("keeps separate bindings for the same product session on different control planes", async () => {
    const { createMysqlRuntimeSessions } = await import("./runtime-sessions");
    const prod = createMysqlRuntimeSessions("prod");
    const pre = createMysqlRuntimeSessions("pre");
    const shared = { ...values, productSessionId: "ses_shared_planes" };

    const prodRow = await prod.bind({ ...shared, sandboxId: "sbx_prod" });
    const preRow = await pre.bind({ ...shared, sandboxId: "sbx_pre" });

    expect(prodRow.id).not.toBe(preRow.id);
    expect(await prod.findByProductSessionId("ses_shared_planes")).toMatchObject({
      sandboxId: "sbx_prod",
      controlPlane: "prod",
    });
    expect(await pre.findByProductSessionId("ses_shared_planes")).toMatchObject({
      sandboxId: "sbx_pre",
      controlPlane: "pre",
    });

    await pre.deleteByProductSessionId("ses_shared_planes");
    expect(await pre.findByProductSessionId("ses_shared_planes")).toBeNull();
    expect(await prod.findByProductSessionId("ses_shared_planes")).toMatchObject({ id: prodRow.id });
  });
});

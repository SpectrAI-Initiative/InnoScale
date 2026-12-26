import { describe, expect, it } from "vitest";
import { presentOverview } from "./host-state";
import { MemorySandboxStore } from "./store";
import type { SandboxRecord } from "./types";

it("shares account slots but not session control across pre and prod", async () => {
  const shared = new Map<string, SandboxRecord>();
  const pre = new MemorySandboxStore("pre3", shared);
  for (const plane of ["prod", "pre", "daily"]) {
    await new MemorySandboxStore(plane, shared).insert(record({ id: plane, sessionId: "same", controlPlane: plane }));
  }
  await pre.insert(record({ id: "other", userId: "u2", sessionId: "other", controlPlane: "pre3" }));
  const rows = await pre.listByUser("u1", undefined, "account");
  const view = presentOverview(rows, 2, new Map(), undefined, undefined, undefined, "pre3");
  expect(view.activeCount).toBe(2);
  expect(view.hosts).toEqual([]);
  expect(view.remoteHosts?.map((h) => h.environment)).toEqual(["prod", "pre"]);
  expect(await pre.findLiveBySession("same")).toBeNull();
  expect(await new MemorySandboxStore("daily", shared).listByUser("u1", undefined, "account")).toHaveLength(1);
});

function record(partial: Partial<SandboxRecord> & Pick<SandboxRecord, "id" | "sessionId" | "controlPlane">): SandboxRecord {
  const now = "2026-12-01T00:00:00.000Z";
  return {
    userId: "u1",
    workspaceId: "w1",
    provider: "docker",
    providerRef: null,
    tier: "general",
    cpu: 4,
    memoryMiB: 8192,
    diskGiB: 10,
    runtimePin: "v1",
    endpoint: null,
    status: "bound",
    statusDetail: null,
    lastCheckpointId: null,
    lastCheckpointAt: null,
    lastActiveAt: now,
    createdAt: now,
    updatedAt: now,
    readyAt: now,
    releasedAt: null,
    releaseReason: null,
    ...partial,
  };
}

describe("MemorySandboxStore control plane scope", () => {
  it("keeps live sandboxes for the same session isolated across control planes", async () => {
    const shared = new Map<string, SandboxRecord>();
    const prod = new MemorySandboxStore("prod", shared);
    const pre = new MemorySandboxStore("pre", shared);

    await prod.insert(record({ id: "sbx_prod", sessionId: "ses_1", controlPlane: "prod" }));
    await pre.insert(record({ id: "sbx_pre", sessionId: "ses_1", controlPlane: "pre" }));

    expect(await prod.findLiveBySession("ses_1")).toMatchObject({ id: "sbx_prod", controlPlane: "prod" });
    expect(await pre.findLiveBySession("ses_1")).toMatchObject({ id: "sbx_pre", controlPlane: "pre" });
    expect(await prod.list()).toHaveLength(1);
    expect(await pre.list()).toHaveLength(1);
    expect(await prod.countByStatus(["bound"], "u1")).toBe(1);
    expect(await pre.countByStatus(["bound"], "u1")).toBe(1);
  });

  it("does not update or reclaim another control plane's row by id", async () => {
    const shared = new Map<string, SandboxRecord>();
    const prod = new MemorySandboxStore("prod", shared);
    const pre = new MemorySandboxStore("pre", shared);

    await prod.insert(record({ id: "sbx_prod", sessionId: "ses_1", controlPlane: "prod" }));
    expect(await pre.get("sbx_prod")).toBeNull();
    expect(await pre.update("sbx_prod", { status: "failed" })).toBeNull();
    expect(await prod.get("sbx_prod")).toMatchObject({ status: "bound" });
  });
});

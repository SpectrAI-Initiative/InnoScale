import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UIMessage } from "ai";
import { createAgentHistoryStore, type CosOps } from "./agent-history";
import { CosPreconditionError } from "./cos-client";
import type { CosConfig } from "./cos-config";
import {
  createMysqlAgentHistoryStore,
  MemoryAgentSessionDirectory,
  seedWorkspaceDefaultSession,
} from "./mysql-agent-sessions";

const config: CosConfig = {
  secretId: "AKIDtest",
  secretKey: "secret",
  bucket: "innoscale-test-bucket",
  region: "ap-shanghai",
  keyPrefix: "agent",
};

function textMessage(id: string, text: string): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

function countingCos() {
  const objects = new Map<string, { body: string; etag: string }>();
  let n = 0;
  let gets = 0;
  let puts = 0;
  let deletes = 0;
  const ops: CosOps = {
    async getObject(_c, key) {
      gets += 1;
      const obj = objects.get(key);
      return obj ? { body: obj.body, etag: obj.etag } : null;
    },
    async putObject(_c, key, body, putOptions) {
      puts += 1;
      const existing = objects.get(key);
      if (putOptions?.ifNoneMatch === "*" && existing) throw new CosPreconditionError();
      if (putOptions?.ifMatch && (!existing || existing.etag !== putOptions.ifMatch)) {
        throw new CosPreconditionError();
      }
      const etag = `"etag-${++n}"`;
      objects.set(key, { body, etag });
      return etag;
    },
    async deleteObject(_c, key) {
      deletes += 1;
      objects.delete(key);
    },
  };
  return {
    objects,
    ops,
    counts: () => ({ gets, puts, deletes }),
    resetCounts: () => {
      gets = 0;
      puts = 0;
      deletes = 0;
    },
  };
}

describe("createMysqlAgentHistoryStore", () => {
  let cos: ReturnType<typeof countingCos>;
  let cosStore: ReturnType<typeof createAgentHistoryStore>;
  let directory: MemoryAgentSessionDirectory;
  let store: ReturnType<typeof createMysqlAgentHistoryStore>;

  beforeEach(() => {
    cos = countingCos();
    cosStore = createAgentHistoryStore({ config, cos: cos.ops });
    directory = new MemoryAgentSessionDirectory();
    store = createMysqlAgentHistoryStore({ directory, cosStore });
  });

  it("seeds a new workspace and serves list/create/rename/get/peek with ZERO COS round-trips", async () => {
    const seeded = await seedWorkspaceDefaultSession(directory, "alice", "ws-fast");
    expect(seeded.name).toBe("新对话");
    expect(cos.counts()).toEqual({ gets: 0, puts: 0, deletes: 0 });

    const listed = await store.listSessions("alice", "ws-fast");
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0].id).toBe(seeded.id);

    // 5 concurrent creates + 1 rename in parallel, all serialized in MySQL with 0 COS calls.
    const [c1, c2, c3, c4, c5, renamed] = await Promise.all([
      store.createSession("alice", "ws-fast"),
      store.createSession("alice", "ws-fast"),
      store.createSession("alice", "ws-fast"),
      store.createSession("alice", "ws-fast"),
      store.createSession("alice", "ws-fast"),
      store.renameSession("alice", "ws-fast", seeded.id, "T16-Renamed"),
    ]);
    expect(renamed.sessions.length).toBeGreaterThanOrEqual(1);
    const createdIds = [c1, c2, c3, c4, c5].map((c) => c.session.id);

    const after = await store.listSessions("alice", "ws-fast");
    expect(after.sessions).toHaveLength(6);
    expect(after.sessions.map((s) => s.id)).toEqual(expect.arrayContaining([seeded.id, ...createdIds]));
    expect(after.sessions.find((s) => s.id === seeded.id)?.name).toBe("T16-Renamed");

    // Distinct sequential names assigned with zero collisions.
    const names = after.sessions.map((s) => s.name);
    expect(new Set(names).size).toBe(6);

    // Read empty session & batch name lookup both touch 0 COS objects.
    const detail = await store.getSession("alice", "ws-fast", seeded.id);
    expect(detail.messages).toEqual([]);
    expect(detail.session.name).toBe("T16-Renamed");

    const nameMap = await store.getSessionNamesByIds("alice", [seeded.id, createdIds[0]]);
    expect(nameMap.get(seeded.id)).toBe("T16-Renamed");
    expect(await store.getSessionNamesByIds("bob", [seeded.id, ...createdIds])).toEqual(new Map());
    expect(await store.peekSessions("alice", "ws-fast")).toHaveLength(6);

    expect(cos.counts()).toEqual({ gets: 0, puts: 0, deletes: 0 });
  });

  it("lazily imports legacy COS index.json exactly once and never touches index.json afterward", async () => {
    // Populate legacy COS workspace directly.
    const legacy = await cosStore.createSession("alice", "ws-legacy", "Legacy Study");
    await cosStore.putSessionMessages("alice", "ws-legacy", legacy.session.id, [
      textMessage("m1", "legacy question"),
    ]);
    cos.resetCounts();

    // A host overview must not trigger a legacy import before this workspace is opened.
    expect(await store.getSessionNamesByIds("alice", [legacy.session.id])).toEqual(new Map());
    expect(cos.counts().gets).toBe(0);
    const listed1 = await store.listSessions("alice", "ws-legacy");
    expect(listed1.sessions).toHaveLength(1);
    expect(listed1.sessions[0].name).toBe("Legacy Study");
    expect(cos.counts().gets).toBe(1); // read index.json once

    cos.resetCounts();
    const listed2 = await store.listSessions("alice", "ws-legacy");
    expect(listed2.sessions).toHaveLength(1);
    expect(await store.peekSessions("alice", "ws-legacy")).toHaveLength(1);
    expect(await store.sessionExists("alice", "ws-legacy", legacy.session.id)).toBe(true);
    expect(cos.counts()).toEqual({ gets: 0, puts: 0, deletes: 0 });

    // Reading the legacy session fetches its COS body and merges the latest MySQL title.
    await store.renameSession("alice", "ws-legacy", legacy.session.id, "Renamed Legacy");
    const loaded = await store.getSession("alice", "ws-legacy", legacy.session.id);
    expect(loaded.session.name).toBe("Renamed Legacy");
    expect(loaded.messages).toEqual([textMessage("m1", "legacy question")]);
    expect(cos.counts().puts).toBe(0);
  });

  it("persists OpenCode snapshots directly to COS session body without touching index.json", async () => {
    const seeded = await seedWorkspaceDefaultSession(directory, "alice", "ws-oc");
    cos.resetCounts();

    await store.putOpenCodeSnapshot("alice", "ws-oc", seeded.id, {
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-25T05:00:00.000Z",
      messages: [
        { id: "msg_1", role: "user", text: "hi", opencodeSessionId: "ses_1" },
        { id: "msg_2", role: "assistant", text: "hello", opencodeSessionId: "ses_1" },
      ],
    });

    expect(cos.objects.has(cosStore.indexKey("alice", "ws-oc"))).toBe(false);
    expect(cos.objects.has(cosStore.sessionKey("alice", "ws-oc", seeded.id))).toBe(true);

    const loaded = await store.getSession("alice", "ws-oc", seeded.id);
    expect(loaded.opencode?.messages).toHaveLength(2);
    expect(loaded.session.messageCount).toBe(2);

    // Second snapshot merges cleanly across sandbox rebuilds.
    await store.putOpenCodeSnapshot("alice", "ws-oc", seeded.id, {
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-25T05:05:00.000Z",
      messages: [{ id: "msg_3", role: "user", text: "next", opencodeSessionId: "ses_2" }],
    });
    const merged = await store.getSession("alice", "ws-oc", seeded.id);
    expect(merged.opencode?.messages).toHaveLength(3);
  });

  it("deletes COS body only when hasCosBody is true and preserves at least one session", async () => {
    const s1 = await seedWorkspaceDefaultSession(directory, "alice", "ws-del");
    const s2 = await store.createSession("alice", "ws-del", "Empty");
    await store.putSessionMessages("alice", "ws-del", s1.id, [textMessage("m1", "saved")]);
    cos.resetCounts();

    // Deleting an empty session touches 0 COS objects.
    await store.deleteSession("alice", "ws-del", s2.session.id);
    expect(cos.counts().deletes).toBe(0);

    // Cannot delete last session.
    await expect(store.deleteSession("alice", "ws-del", s1.id)).rejects.toThrow(/Keep at least one session/);

    // Deleting a session with COS body removes its COS body object.
    const s3 = await store.createSession("alice", "ws-del", "Keep");
    await store.deleteSession("alice", "ws-del", s1.id);
    expect(cos.counts().deletes).toBe(1);
    expect(cos.objects.has(cosStore.sessionKey("alice", "ws-del", s1.id))).toBe(false);
    expect((await store.listSessions("alice", "ws-del")).sessions.map((s) => s.id)).toEqual([s3.session.id]);
  });

  it("respects migrateIfEmpty semantics identically to COS store", async () => {
    const fresh = await store.createSession("alice", "ws-mig", "Created elsewhere");
    const res = await store.migrateIfEmpty("alice", "ws-mig", {
      sessions: [
        { id: "empty-cache", name: "Ignore me" },
        { id: "legacy-local", name: "Local chat", messages: [textMessage("m1", "hello")] },
      ],
      activeSessionId: "legacy-local",
    });
    expect(res.migrated).toBe(true);
    expect(res.sessions.map((s) => s.id)).toEqual(expect.arrayContaining([fresh.session.id, "legacy-local"]));
    expect(res.sessions.map((s) => s.id)).not.toContain("empty-cache");
    expect(res.activeSessionId).toBe("legacy-local");

    // Second migration is skipped because workspace is no longer empty.
    const skipped = await store.migrateIfEmpty("alice", "ws-mig", {
      sessions: [{ id: "late", name: "Late", messages: [textMessage("m2", "nope")] }],
    });
    expect(skipped.migrated).toBe(false);
    expect(skipped.sessions.map((s) => s.id)).not.toContain("late");
  });
});

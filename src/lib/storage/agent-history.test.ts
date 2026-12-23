import { beforeEach, describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import { CosPreconditionError } from "./cos-client";
import {
  createAgentHistoryStore,
  historyOwnerId,
  indexIsMigratable,
  nextAgentName,
  type CosOps,
} from "./agent-history";
import type { CosConfig } from "./cos-config";

const config: CosConfig = {
  secretId: "AKIDtest",
  secretKey: "secret",
  bucket: "innoscale-agent-history-daily-1301089369",
  region: "ap-shanghai",
  keyPrefix: "agent",
};

function textMessage(id: string, text: string): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

function memoryCos(options?: { failPuts?: number }): CosOps & { objects: Map<string, { body: string; etag: string }> } {
  const objects = new Map<string, { body: string; etag: string }>();
  let n = 0;
  let remainingFails = options?.failPuts ?? 0;
  return {
    objects,
    async getObject(_config, key) {
      const object = objects.get(key);
      return object ? { body: object.body, etag: object.etag } : null;
    },
    async putObject(_config, key, body, putOptions) {
      if (remainingFails > 0) {
        remainingFails -= 1;
        throw new CosPreconditionError();
      }
      const existing = objects.get(key);
      if (putOptions?.ifNoneMatch === "*" && existing) throw new CosPreconditionError();
      if (putOptions?.ifMatch && (!existing || existing.etag !== putOptions.ifMatch)) {
        throw new CosPreconditionError();
      }
      n += 1;
      const etag = `"etag-${n}"`;
      objects.set(key, { body, etag });
      return etag;
    },
    async deleteObject(_config, key) {
      objects.delete(key);
    },
  };
}

describe("history helpers", () => {
  it("namespaces by workspace owner, not the caller", () => {
    expect(historyOwnerId({ ownerUserId: "u6U0lSh6ov7WOmRKpoVuH" })).toBe("u6U0lSh6ov7WOmRKpoVuH");
    expect(historyOwnerId({ ownerUserId: null })).toBe("anonymous");
  });

  it("names empty indexes 新对话", () => {
    expect(nextAgentName([])).toBe("新对话");
    expect(nextAgentName([{ id: "s", name: "新对话", createdAt: "", updatedAt: "", messageCount: 0 }])).toBe("新对话1");
    expect(nextAgentName([
      { id: "s", name: "新对话", createdAt: "", updatedAt: "", messageCount: 0 },
      { id: "t", name: "新对话1", createdAt: "", updatedAt: "", messageCount: 0 },
    ])).toBe("新对话2");
  });

  it("fills from 1 instead of continuing a high historical number", () => {
    // Regression (2026-12-17): history had 新对话11/12/13 so new sessions
    // started at 14. User expects numbering from 1 sequentially.
    expect(nextAgentName([
      { id: "a", name: "新对话11", createdAt: "", updatedAt: "", messageCount: 0 },
      { id: "b", name: "新对话", createdAt: "", updatedAt: "", messageCount: 0 },
      { id: "c", name: "新对话12", createdAt: "", updatedAt: "", messageCount: 0 },
      { id: "d", name: "新对话13", createdAt: "", updatedAt: "", messageCount: 0 },
    ])).toBe("新对话1");
  });

  it("treats empty indexes as migratable", () => {
    expect(indexIsMigratable(null)).toBe(true);
    expect(indexIsMigratable({
      version: 1,
      activeSessionId: "a",
      sessions: [{ id: "a", name: "任务1", createdAt: "", updatedAt: "", messageCount: 0 }],
    })).toBe(true);
    expect(indexIsMigratable({
      version: 1,
      activeSessionId: "a",
      sessions: [{ id: "a", name: "任务1", createdAt: "", updatedAt: "", messageCount: 2 }],
    })).toBe(false);
  });
});

describe("createAgentHistoryStore", () => {
  let cos: ReturnType<typeof memoryCos>;
  let store: ReturnType<typeof createAgentHistoryStore>;

  beforeEach(() => {
    cos = memoryCos();
    store = createAgentHistoryStore({ config, cos });
  });

  it("isolates two users under different object prefixes", async () => {
    await store.listSessions("user-a", "ws-1");
    await store.listSessions("user-b", "ws-1");
    const keys = [...cos.objects.keys()].sort();
    expect(keys.some((key) => key.startsWith("agent/user-a/ws-1/"))).toBe(true);
    expect(keys.some((key) => key.startsWith("agent/user-b/ws-1/"))).toBe(true);
    expect(keys).toEqual([...keys].sort());
  });

  it("creates a default empty session without leaving the list blank", async () => {
    const listed = await store.listSessions("user-a", "ws-1");
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0].name).toBe("新对话");
    expect(listed.migratable).toBe(true);
    const record = await store.getSession("user-a", "ws-1", listed.sessions[0].id);
    expect(record.messages).toEqual([]);
  });

  it("checks that a session exists without creating or rewriting anything", async () => {
    expect(await store.sessionExists("user-a", "ws-1", "missing")).toBe(false);
    expect(cos.objects.size).toBe(0);

    const created = await store.createSession("user-a", "ws-1", "Lab notes");
    const before = [...cos.objects];
    expect(await store.sessionExists("user-a", "ws-1", created.session.id)).toBe(true);
    expect(await store.sessionExists("user-b", "ws-1", created.session.id)).toBe(false);
    expect(await store.sessionExists("user-a", "ws-1", "../escape")).toBe(false);
    expect([...cos.objects]).toEqual(before);
  });

  it("retries index writes after a lost race", async () => {
    const racing = memoryCos({ failPuts: 1 });
    const racingStore = createAgentHistoryStore({ config, cos: racing });
    const created = await racingStore.createSession("user-a", "ws-1", "Lab notes");
    expect(created.session.name).toBe("Lab notes");
    expect(created.sessions.some((session) => session.name === "Lab notes")).toBe(true);
  });

  it("migrates local sessions only while the server copy is empty", async () => {
    const first = await store.migrateIfEmpty("user-a", "ws-1", {
      sessions: [{
        id: "local-1",
        name: "Cursor chat",
        messages: [textMessage("m1", "hello from cursor")],
      }],
      activeSessionId: "local-1",
    });
    expect(first.migrated).toBe(true);
    expect(first.sessions[0].id).toBe("local-1");

    const skipped = await store.migrateIfEmpty("user-a", "ws-1", {
      sessions: [{
        id: "chrome-1",
        name: "Chrome empty",
        messages: [textMessage("m2", "should not overwrite")],
      }],
    });
    expect(skipped.migrated).toBe(false);
    const record = await store.getSession("user-a", "ws-1", "local-1");
    expect(record.messages).toEqual([textMessage("m1", "hello from cursor")]);
  });

  it("never deletes server sessions when a stale browser uploads its cached list", async () => {
    // Created in another browser, no messages yet: the index is still "migratable".
    const fresh = await store.createSession("user-a", "ws-1", "Made elsewhere");
    expect((await store.listSessions("user-a", "ws-1")).migratable).toBe(true);

    const result = await store.migrateIfEmpty("user-a", "ws-1", {
      sessions: [
        { id: "cached-1", name: "Cached, empty" },
        { id: "legacy-1", name: "Legacy", messages: [textMessage("m1", "from before COS")] },
      ],
      activeSessionId: "legacy-1",
    });

    const ids = result.sessions.map((session) => session.id);
    expect(ids).toContain(fresh.session.id);
    expect(ids).toContain("legacy-1");
    expect(ids).not.toContain("cached-1");
    expect(await store.sessionExists("user-a", "ws-1", fresh.session.id)).toBe(true);
    expect((await store.getSession("user-a", "ws-1", "legacy-1")).messages).toEqual([textMessage("m1", "from before COS")]);

    // Nothing new to add: nothing changes, and it says so.
    const again = await store.migrateIfEmpty("user-a", "ws-1", { sessions: [{ id: "cached-2", name: "Empty" }] });
    expect(again.sessions.map((session) => session.id).sort()).toEqual([...ids].sort());
  });

  it("refuses to delete the last session and merges message puts by id", async () => {
    const listed = await store.listSessions("user-a", "ws-1");
    await expect(store.deleteSession("user-a", "ws-1", listed.sessions[0].id)).rejects.toThrow(
      /Keep at least one session/,
    );

    const sessionId = listed.sessions[0].id;
    await store.putSessionMessages("user-a", "ws-1", sessionId, [textMessage("m1", "one")]);
    const saved = await store.putSessionMessages(
      "user-a",
      "ws-1",
      sessionId,
      [textMessage("m1", "one plus more text"), textMessage("m2", "two")],
      { etag: `"stale"` },
    );
    expect(saved.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect((saved.messages[0].parts[0] as { text: string }).text).toBe("one plus more text");
  });

  it("keeps an OpenCode snapshot on the session object and across a later message put", async () => {
    const created = await store.createSession("user-a", "ws-1", "Lab notes");
    const sessionId = created.session.id;
    await store.putSessionMessages("user-a", "ws-1", sessionId, [textMessage("m1", "one")]);
    await store.putOpenCodeSnapshot("user-a", "ws-1", sessionId, {
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-06T00:00:00.000Z",
      messages: [{ id: "msg_1", type: "user", opencodeSessionId: "ses_oc" }],
    });

    const loaded = await store.getSession("user-a", "ws-1", sessionId);
    expect(loaded.messages).toEqual([textMessage("m1", "one")]);
    expect(loaded.opencode).toEqual({
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-06T00:00:00.000Z",
      messages: [{ id: "msg_1", type: "user", opencodeSessionId: "ses_oc" }],
    });
    const raw = JSON.parse(cos.objects.get(store.sessionKey("user-a", "ws-1", sessionId))!.body);
    expect(raw.opencode.format).toBe("opencode");
    expect(raw.messages).toHaveLength(1);

    await store.putSessionMessages("user-a", "ws-1", sessionId, [
      textMessage("m1", "one"),
      textMessage("m2", "two"),
    ]);
    const again = await store.getSession("user-a", "ws-1", sessionId);
    expect(again.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(again.opencode?.format).toBe("opencode");
  });

  it("rejects ids that would escape the owner prefix", async () => {
    await expect(store.listSessions("../other", "ws-1")).rejects.toThrow(/Invalid owner/);
    await expect(store.getSession("user-a", "ws-1", "sess/../x")).rejects.toThrow(/Invalid session/);
  });

  it("U42: deletes workspace index and session objects without recreating defaults when missing", async () => {
    expect(await store.deleteWorkspaceHistory("user-a", "ws-empty")).toEqual({ deletedSessionIds: [] });
    expect(cos.objects.has(store.indexKey("user-a", "ws-empty"))).toBe(false);

    const first = await store.listSessions("user-a", "ws-del");
    const second = await store.createSession("user-a", "ws-del", "Extra");
    const ids = [first.sessions[0].id, second.session.id];
    const removed = await store.deleteWorkspaceHistory("user-a", "ws-del");
    expect(removed.deletedSessionIds.sort()).toEqual(ids.sort());
    expect(cos.objects.has(store.indexKey("user-a", "ws-del"))).toBe(false);
    for (const id of ids) {
      expect(cos.objects.has(store.sessionKey("user-a", "ws-del", id))).toBe(false);
    }
  });

  it("U52: persists per-session model and agentMode via updateSession and keeps them across message/snapshot writes", async () => {
    const created = await store.createSession("user-a", "ws-1", "Model Prefs");
    const sid = created.session.id;

    await expect(store.updateSession("user-a", "ws-1", sid, {})).rejects.toThrow(/Nothing to update/);

    const patched = await store.updateSession("user-a", "ws-1", sid, {
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });
    expect(patched.sessions.find((s) => s.id === sid)).toMatchObject({
      name: "Model Prefs",
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });

    await store.putSessionMessages("user-a", "ws-1", sid, [textMessage("m1", "hi")]);
    await store.putOpenCodeSnapshot("user-a", "ws-1", sid, {
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-16T00:00:00.000Z",
      messages: [{ id: "msg_1", type: "user", opencodeSessionId: "ses_oc" }],
    });

    const loaded = await store.getSession("user-a", "ws-1", sid);
    expect(loaded.session).toMatchObject({
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });
    const relisted = await store.listSessions("user-a", "ws-1");
    expect(relisted.sessions.find((s) => s.id === sid)).toMatchObject({
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });
  });

  it("U51: persists and clears cross-device draft via updateSession without bumping updatedAt", async () => {
    const created = await store.createSession("user-a", "ws-1", "Draft Session");
    const sid = created.session.id;
    const initialUpdatedAt = created.session.updatedAt;

    const saved = await store.updateSession("user-a", "ws-1", sid, {
      draft: "Cross-device draft line 1\nLine 2",
    });
    const savedMeta = saved.sessions.find((s) => s.id === sid);
    expect(savedMeta?.draft).toBe("Cross-device draft line 1\nLine 2");
    expect(savedMeta?.updatedAt).toBe(initialUpdatedAt);

    const detail = await store.getSession("user-a", "ws-1", sid);
    expect(detail.session.draft).toBe("Cross-device draft line 1\nLine 2");

    const cleared = await store.updateSession("user-a", "ws-1", sid, { draft: "" });
    expect(cleared.sessions.find((s) => s.id === sid)?.draft).toBeUndefined();
    const afterClear = await store.getSession("user-a", "ws-1", sid);
    expect(afterClear.session.draft).toBeUndefined();
  });
});

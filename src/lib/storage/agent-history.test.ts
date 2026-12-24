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

  it("merges OpenCode snapshots across fresh sandbox rebuilds instead of overwriting prior turns", async () => {
    const created = await store.createSession("user-a", "ws-1", "Queued session");
    const sessionId = created.session.id;

    await store.putOpenCodeSnapshot("user-a", "ws-1", sessionId, {
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-24T10:00:00.000Z",
      messages: [
        { id: "msg_1", role: "user", text: "first question", opencodeSessionId: "ses_oc_1" },
        { id: "msg_2", role: "assistant", text: "first answer", opencodeSessionId: "ses_oc_1" },
      ],
    });

    // Fresh replacement sandbox only holds messages for ses_oc_2.
    await store.putOpenCodeSnapshot("user-a", "ws-1", sessionId, {
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-24T10:05:00.000Z",
      messages: [
        { id: "msg_3", role: "user", text: "queued question", opencodeSessionId: "ses_oc_2" },
        { id: "msg_4", role: "assistant", text: "second answer", opencodeSessionId: "ses_oc_2" },
      ],
    });

    const loaded = await store.getSession("user-a", "ws-1", sessionId);
    expect(loaded.opencode?.messages.map((m) => (m as { id: string }).id)).toEqual([
      "msg_1",
      "msg_2",
      "msg_3",
      "msg_4",
    ]);
    expect(loaded.session.messageCount).toBe(4);

    // Updating an existing message id in place must not create duplicates.
    await store.putOpenCodeSnapshot("user-a", "ws-1", sessionId, {
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-24T10:06:00.000Z",
      messages: [
        { id: "msg_3", role: "user", text: "queued question", opencodeSessionId: "ses_oc_2" },
        { id: "msg_4", role: "assistant", text: "second answer revised", opencodeSessionId: "ses_oc_2" },
      ],
    });
    const updated = await store.getSession("user-a", "ws-1", sessionId);
    expect(updated.opencode?.messages.map((m) => (m as { id: string; text: string }).text)).toEqual([
      "first question",
      "first answer",
      "queued question",
      "second answer revised",
    ]);
  });

  it("does not rewrite index.json on listSessions or getSession once sessions exist", async () => {
    const created = await store.createSession("user-a", "ws-1", "Session A");
    const indexObj = cos.objects.get(store.indexKey("user-a", "ws-1"));
    expect(indexObj).toBeTruthy();

    let putCalls = 0;
    const origPut = cos.putObject;
    cos.putObject = async (...args) => {
      putCalls += 1;
      return origPut(...args);
    };

    const listed = await store.listSessions("user-a", "ws-1");
    expect(listed.sessions.some((s) => s.id === created.session.id)).toBe(true);
    await store.getSession("user-a", "ws-1", created.session.id);
    const peeked = await store.peekSessions("user-a", "ws-1");
    expect(peeked.some((s) => s.id === created.session.id)).toBe(true);

    expect(putCalls).toBe(0);
    expect(cos.objects.get(store.indexKey("user-a", "ws-1"))?.etag).toBe(indexObj!.etag);
  });

  it("serializes concurrent listSessions and createSession even when COS ignores preconditions", async () => {
    const noPreconditionCos: CosOps = {
      async getObject(c, key) {
        await new Promise((r) => setTimeout(r, 5));
        return cos.getObject(c, key);
      },
      async putObject(c, key, body) {
        await new Promise((r) => setTimeout(r, 5));
        // Real Tencent COS ignores If-None-Match / If-Match on PUT Object.
        return cos.putObject(c, key, body, undefined);
      },
      async deleteObject(c, key) {
        return cos.deleteObject(c, key);
      },
    };
    const concurrentStore = createAgentHistoryStore({ config, cos: noPreconditionCos });

    const [listed, created] = await Promise.all([
      concurrentStore.listSessions("user-a", "ws-concurrent"),
      concurrentStore.createSession("user-a", "ws-concurrent", "Quick new chat"),
    ]);

    const defaultId = listed.sessions[0].id;
    await expect(concurrentStore.getSession("user-a", "ws-concurrent", defaultId)).resolves.toMatchObject({
      session: { id: defaultId },
    });
    await expect(concurrentStore.getSession("user-a", "ws-concurrent", created.session.id)).resolves.toMatchObject({
      session: { id: created.session.id, name: "Quick new chat" },
    });
  });

  it("shares the index lock across separate createAgentHistoryStore instances (per-request getAgentHistoryStore)", async () => {
    const delayedCos: CosOps = {
      async getObject(c, key) {
        await new Promise((r) => setTimeout(r, 8));
        return cos.getObject(c, key);
      },
      async putObject(c, key, body) {
        await new Promise((r) => setTimeout(r, 8));
        return cos.putObject(c, key, body, undefined);
      },
      async deleteObject(c, key) {
        return cos.deleteObject(c, key);
      },
    };
    const store1 = createAgentHistoryStore({ config, cos: delayedCos });
    const store2 = createAgentHistoryStore({ config, cos: delayedCos });

    const [listed, createdA, createdB] = await Promise.all([
      store1.listSessions("user-a", "ws-cross-instance"),
      store1.createSession("user-a", "ws-cross-instance", "Cross instance chat A"),
      store2.createSession("user-a", "ws-cross-instance", "Cross instance chat B"),
    ]);

    const defaultId = listed.sessions[0].id;
    await expect(store2.getSession("user-a", "ws-cross-instance", defaultId)).resolves.toMatchObject({
      session: { id: defaultId },
    });
    await expect(store2.getSession("user-a", "ws-cross-instance", createdA.session.id)).resolves.toMatchObject({
      session: { id: createdA.session.id, name: "Cross instance chat A" },
    });
    await expect(store1.getSession("user-a", "ws-cross-instance", createdB.session.id)).resolves.toMatchObject({
      session: { id: createdB.session.id, name: "Cross instance chat B" },
    });
    const renamed = await store2.renameSession(
      "user-a",
      "ws-cross-instance",
      createdB.session.id,
      "Renamed cross instance",
    );
    expect(renamed.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: createdA.session.id, name: "Cross instance chat A" }),
        expect.objectContaining({ id: createdB.session.id, name: "Renamed cross instance" }),
      ]),
    );
  });

  it("rejects ids that would escape the owner prefix", async () => {
    await expect(store.listSessions("../other", "ws-1")).rejects.toThrow(/Invalid owner/);
    await expect(store.getSession("user-a", "ws-1", "sess/../x")).rejects.toThrow(/Invalid session/);
  });
});

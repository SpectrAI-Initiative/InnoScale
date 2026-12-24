import { describe, expect, it, vi } from "vitest";
import type { OpenCodeTranscriptSnapshot } from "@/lib/storage/agent-history";
import type { RuntimeSession } from "../runtime-sessions";
import { syncSandboxTranscript } from "./l1-sync";

function makeBinding(overrides: Partial<RuntimeSession> = {}): RuntimeSession {
  return {
    id: "bind_1",
    productSessionId: "prod_ses_1",
    controlPlane: "prod",
    workspaceId: "ws_1",
    ownerUserId: "user_1",
    runtime: "opencode",
    directory: "/research/users/user_1/ws_1",
    sandboxId: "sbx_1",
    opencodeSessionIds: ["ses_oc_1"],
    runtimePin: "2.4.3",
    l2CheckpointKey: null,
    state: "ready",
    ...overrides,
  };
}

describe("syncSandboxTranscript (L1 sync)", () => {
  it("L1: exports messages tagged with opencodeSessionId into COS putOpenCodeSnapshot", async () => {
    const putOpenCodeSnapshot = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toMatch(/^Basic /);
      expect(headers["x-opencode-directory"]).toBe(encodeURIComponent("/research/users/user_1/ws_1"));
      expect(headers["x-access-token"]).toBe("tok_1");
      return new Response(
        JSON.stringify({
          data: [
            { id: "msg_1", type: "user", text: "hello" },
            { id: "msg_2", type: "assistant", text: "hi there" },
          ],
          cursor: {},
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const fixedNow = new Date("2026-12-08T12:00:00.000Z");
    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096/" },
      sessions: { findByProductSessionId: async () => makeBinding() },
      store: { putOpenCodeSnapshot },
      password: "pw",
      extraHeaders: { "x-access-token": "tok_1" },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `http://127.0.0.1:4096/api/session/ses_oc_1/message?limit=200&order=asc&location[directory]=${encodeURIComponent("/research/users/user_1/ws_1")}`,
    );
    expect(putOpenCodeSnapshot).toHaveBeenCalledTimes(1);
    const [ownerUserId, workspaceId, productSessionId, snapshot] = putOpenCodeSnapshot.mock.calls[0] as unknown as [
      string,
      string,
      string,
      OpenCodeTranscriptSnapshot,
    ];
    expect(ownerUserId).toBe("user_1");
    expect(workspaceId).toBe("ws_1");
    expect(productSessionId).toBe("prod_ses_1");
    expect(snapshot).toEqual({
      version: 1,
      format: "opencode",
      syncedAt: "2026-12-08T12:00:00.000Z",
      messages: [
        { id: "msg_1", type: "user", text: "hello", opencodeSessionId: "ses_oc_1" },
        { id: "msg_2", type: "assistant", text: "hi there", opencodeSessionId: "ses_oc_1" },
      ],
    });
  });

  it("L2: skips writing COS when endpoint, binding, or opencodeSessionIds are missing", async () => {
    const putOpenCodeSnapshot = vi.fn(async () => undefined);
    const fetchMock = vi.fn();

    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: null },
      sessions: { findByProductSessionId: async () => makeBinding() },
      store: { putOpenCodeSnapshot },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      sessions: { findByProductSessionId: async () => null },
      store: { putOpenCodeSnapshot },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      sessions: { findByProductSessionId: async () => makeBinding({ opencodeSessionIds: [] }) },
      store: { putOpenCodeSnapshot },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(putOpenCodeSnapshot).not.toHaveBeenCalled();
  });

  it("L2: does not overwrite COS with an empty transcript when the runtime session has no messages", async () => {
    const putOpenCodeSnapshot = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }));

    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      sessions: { findByProductSessionId: async () => makeBinding() },
      store: { putOpenCodeSnapshot },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalled();
    expect(putOpenCodeSnapshot).not.toHaveBeenCalled();
  });

  it("L3a: merges paginated cursor responses without combining cursor with order", async () => {
    const putOpenCodeSnapshot = vi.fn(async () => undefined);
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      urls.push(s);
      if (!s.includes("cursor=")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "m1" }],
            cursor: { next: "cur_2" },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: "m2" }],
          cursor: {},
        }),
        { status: 200 },
      );
    });

    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      sessions: { findByProductSessionId: async () => makeBinding() },
      store: { putOpenCodeSnapshot },
      fetchImpl: fetchMock as unknown as typeof fetch,
      pageLimit: 50,
    });

    const dirQuery = `location[directory]=${encodeURIComponent("/research/users/user_1/ws_1")}`;
    expect(urls).toEqual([
      `http://127.0.0.1:4096/api/session/ses_oc_1/message?limit=50&order=asc&${dirQuery}`,
      `http://127.0.0.1:4096/api/session/ses_oc_1/message?limit=50&cursor=cur_2&${dirQuery}`,
    ]);
    expect(urls[1]).not.toContain("order=");
    const snapshot = (putOpenCodeSnapshot.mock.calls[0] as unknown[])[3] as OpenCodeTranscriptSnapshot;
    expect(snapshot.truncated).toBeUndefined();
    expect(snapshot.messages).toHaveLength(2);
  });

  it("L3b: sets truncated=true and still writes fetched pages when page cap or time budget is exceeded", async () => {
    const putOpenCodeSnapshot = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [{ id: "m1" }],
          cursor: { next: "more" },
        }),
        { status: 200 },
      ),
    );

    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      sessions: { findByProductSessionId: async () => makeBinding() },
      store: { putOpenCodeSnapshot },
      fetchImpl: fetchMock as unknown as typeof fetch,
      maxPagesPerSession: 1,
    });

    expect(putOpenCodeSnapshot).toHaveBeenCalledTimes(1);
    const snapshot = (putOpenCodeSnapshot.mock.calls[0] as unknown[])[3] as OpenCodeTranscriptSnapshot;
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.messages).toHaveLength(1);

    let tick = 0;
    const putBudget = vi.fn(async () => undefined);
    const fetchBudget = vi.fn(async () => {
      tick += 25_000;
      return new Response(
        JSON.stringify({
          data: [{ id: "m_early" }],
          cursor: { next: "page2" },
        }),
        { status: 200 },
      );
    });

    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      sessions: { findByProductSessionId: async () => makeBinding() },
      store: { putOpenCodeSnapshot: putBudget },
      fetchImpl: fetchBudget as unknown as typeof fetch,
      now: () => new Date(1_700_000_000_000 + tick),
      budgetMs: 20_000,
    });

    expect(putBudget).toHaveBeenCalledTimes(1);
    const budgetSnap = (putBudget.mock.calls[0] as unknown[])[3] as OpenCodeTranscriptSnapshot;
    expect(budgetSnap.truncated).toBe(true);
    expect(budgetSnap.messages).toHaveLength(1);
  });

  it("L3c: throws and does not overwrite COS when all runtime sessions fail", async () => {
    const putOpenCodeSnapshot = vi.fn(async () => undefined);
    const warn = vi.fn();
    const fetchMock = vi.fn(async () => new Response("down", { status: 502 }));

    await expect(
      syncSandboxTranscript({
        record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
        sessions: { findByProductSessionId: async () => makeBinding() },
        store: { putOpenCodeSnapshot },
        fetchImpl: fetchMock as unknown as typeof fetch,
        log: { warn },
      }),
    ).rejects.toThrow(/Failed to export OpenCode transcript/);

    expect(putOpenCodeSnapshot).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("L4: refreshes auth headers and retries once on 401/403 before exporting", async () => {
    const putOpenCodeSnapshot = vi.fn(async () => undefined);
    const refreshHeaders = vi.fn(async () => ({ "x-access-token": "fresh_tok" }));
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      if (headers["x-access-token"] === "stale_tok") {
        return new Response("unauthorized", { status: 401 });
      }
      expect(headers["x-access-token"]).toBe("fresh_tok");
      return new Response(
        JSON.stringify({ data: [{ id: "msg_1", type: "assistant", text: "saved answer" }], cursor: {} }),
        { status: 200 },
      );
    });

    await syncSandboxTranscript({
      record: { id: "sbx_1", sessionId: "prod_ses_1", endpoint: "http://127.0.0.1:4096" },
      sessions: { findByProductSessionId: async () => makeBinding() },
      store: { putOpenCodeSnapshot },
      extraHeaders: { "x-access-token": "stale_tok" },
      refreshHeaders,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(refreshHeaders).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(putOpenCodeSnapshot).toHaveBeenCalledTimes(1);
  });
});

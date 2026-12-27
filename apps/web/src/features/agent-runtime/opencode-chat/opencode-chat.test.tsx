import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentRuntimeApi, AgentRuntimeInfo } from "@/api/opencode-runtime";
import { LOCALE_COOKIE } from "@/i18n";
import { LocaleProvider } from "@/i18n/locale-provider";
import { clearAllBackgroundLaunches, startBackgroundLaunch } from "../background-launches";
import { applySettledCreditsBySession, parseSettledUsageBySession } from "./settled-credits";
import { ColdHistoryView, OpencodeChat } from "./opencode-chat";

function readyInfo(productSessionId: string, ocId: string): AgentRuntimeInfo {
  return {
    productSessionId,
    opencodeSessionId: ocId,
    runtimePin: "2.4.3",
    gatewayBaseUrl: "/api/opencode",
    state: "ready",
    progress: null,
    error: null,
    billing: null,
    host: { state: "idle", lastActiveAt: "2026-12-24T10:00:00.000Z" },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("OpencodeChat COS history preservation", () => {
  afterEach(() => {
    cleanup();
    clearAllBackgroundLaunches();
    window.sessionStorage.clear();
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.cookie = `${LOCALE_COOKIE}=zh; path=/`;
  });

  function openHistory(onHistoryFallback = vi.fn()) {
    return render(
      <LocaleProvider>
        <OpencodeChat serverUrl="/api/opencode" sessionId="oc_lease" productSessionId="prod-lease"
          workspaceId="ws-1" locale="zh" onGatewaySignal={vi.fn()} onHistoryFallback={onHistoryFallback} />
      </LocaleProvider>,
    );
  }

  it("shows a promoted prompt until history loads without posting it again", async () => {
    const loaded = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/message?") ? loaded.promise : jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <LocaleProvider>
        <OpencodeChat serverUrl="/api/opencode" sessionId="oc_queue" productSessionId="prod-queue"
          workspaceId="ws-1" locale="zh" onGatewaySignal={vi.fn()} historyPreview="queue-marker" />
      </LocaleProvider>,
    );
    expect(screen.getByTestId("attaching-prompt")).toHaveTextContent("queue-marker");
    await act(async () => {
      loaded.resolve(jsonResponse({ data: [
        { id: "msg_c", type: "user", text: "queue-marker", time: { created: Date.now() } },
      ] }));
    });
    await waitFor(() => expect(screen.queryByTestId("attaching-prompt")).toBeNull());
    expect(screen.getAllByText("queue-marker")).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/prompt"))).toBe(false);
  });

  it("renders v2 text fragments before polling, ignores another session and reconciles the full text", async () => {
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { feed = controller; } });
    vi.stubGlobal("fetch", async (url: string) => url.endsWith("/event")
      ? new Response(stream) : jsonResponse({ data: [], messages: [] }));
    openHistory();
    const write = async (type: string, payload: Record<string, unknown>) => act(async () => {
      const data = { sessionID: "oc_lease", assistantMessageID: "a", ordinal: 0, ...payload };
      const chunk = new TextEncoder().encode(`data: ${JSON.stringify({ type, data })}\r\n\r\n`);
      feed.enqueue(chunk.slice(0, -1));
      feed.enqueue(chunk.slice(-1));
    });
    await write("session.text.delta", { sessionID: "oc_elsewhere", delta: "wrong session" });
    await write("session.reasoning.delta", { delta: "internal notes" });
    await write("session.text.delta", { delta: "first" });
    expect(screen.getByText("first")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "终止" })).toBeEnabled();
    expect(screen.queryByText("wrong session")).toBeNull();
    await write("session.text.delta", { delta: " second" });
    expect(screen.getByText("first second")).toBeInTheDocument();
    await write("session.text.ended", { text: "first second." });
    expect(screen.getAllByText("first second.")).toHaveLength(1);
    feed.close();
  });

  it("does not overlap slow transcript reads and aborts the active read on unmount", async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).includes("/message?")) return jsonResponse({});
        signals.push(init!.signal!);
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }));
      const view = openHistory();
      await act(async () => { await vi.advanceTimersByTimeAsync(6100); });
      expect(signals).toHaveLength(1);
      view.unmount();
      expect(signals[0].aborted).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(6100); });
      expect(signals).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requests a runtime check on archive handoff and stops polling the old lease every two seconds", async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes("/message?")) return jsonResponse({});
        reads++;
        return new Response(null, { status: 204, headers: { "x-innoscale-history-fallback": "l1" } });
      }));
      const check = vi.fn();
      openHistory(check);
      await act(async () => { await vi.advanceTimersByTimeAsync(6100); });
      expect(check).toHaveBeenCalledTimes(1);
      expect(reads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([404, 502])("keeps a genuine %i retryable when L1 is empty, without waiting for backoff", async (status) => {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes("/message?")) return jsonResponse({ messages: [] });
      if (++reads === 1) return jsonResponse({ error: "unavailable" }, status);
      return jsonResponse({ data: [{ id: "m1", type: "user", text: "请求恢复" }] });
    }));
    openHistory();
    const retry = await screen.findByTestId("chat-history-retry");
    expect(document.querySelector(".oc-chat-empty")).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText("请求恢复")).toBeTruthy();
    expect(reads).toBe(2);
  });

  async function bootQueuedPrompt(productSessionId: string, ocId: string, prompt: string) {
    const runtimeApi = {
      continue: vi.fn().mockResolvedValue(readyInfo(productSessionId, ocId)),
    } as unknown as AgentRuntimeApi;
    await act(async () => {
      startBackgroundLaunch({
        workspaceId: "ws-1",
        sessionId: productSessionId,
        prompt,
        runtimeApi,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("loads COS prior Q&A even when a queued boot seeds an optimistic local prompt and Gateway returns empty", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/prompt")) return jsonResponse({ id: "msg_boot" });
      if (url.includes("/api/opencode/api/event")) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("/api/opencode/api/session/oc_new/message")) {
        return jsonResponse({ data: [] });
      }
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-1")) {
        return jsonResponse({
          id: "prod-1",
          name: "Research",
          createdAt: "2026-12-24T09:00:00.000Z",
          messages: [],
          opencode: {
            version: 1,
            format: "opencode",
            exportedAt: "2026-12-24T09:30:00.000Z",
            messages: [
              { id: "msg_u1", role: "user", time: { created: 1000 }, parts: [{ type: "text", text: "之前的问题" }] },
              { id: "msg_a1", role: "assistant", time: { created: 2000 }, parts: [{ type: "text", text: "之前的完整答案" }] },
            ],
          },
        });
      }
      if (url.includes("/api/billing/session-usage")) return jsonResponse({ turns: [] });
      if (url.includes("/api/skills")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    await bootQueuedPrompt("prod-1", "oc_new", "排队后的新问题");

    render(
      <LocaleProvider>
        <OpencodeChat
          serverUrl="/api/opencode"
          sessionId="oc_new"
          productSessionId="prod-1"
          workspaceId="ws-1"
          locale="zh"
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("之前的问题")).toBeTruthy();
      expect(screen.getByText("之前的完整答案")).toBeTruthy();
      expect(screen.getByText("排队后的新问题")).toBeTruthy();
      expect(screen.getByRole("button", { name: "正在提交消息…" })).toBeDisabled();
    });
  });

  it("merges COS prior Q&A before fresh-sandbox messages when Gateway already holds the new turn", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/prompt")) return jsonResponse({ id: "msg_boot" });
      if (url.includes("/api/opencode/api/event")) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("/api/opencode/api/session/oc_fresh/message")) {
        return jsonResponse({
          data: [
            { id: "msg_u2", role: "user", time: { created: 3000 }, parts: [{ type: "text", text: "排队后的新问题" }] },
            { id: "msg_a2", role: "assistant", finish: "stop", time: { created: 4000, completed: 4100 }, parts: [{ type: "text", text: "新沙箱的回复" }] },
          ],
        });
      }
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-2")) {
        return jsonResponse({
          id: "prod-2",
          name: "Research",
          createdAt: "2026-12-24T09:00:00.000Z",
          messages: [],
          opencode: {
            version: 1,
            format: "opencode",
            exportedAt: "2026-12-24T09:30:00.000Z",
            messages: [
              { id: "msg_u1", role: "user", time: { created: 1000 }, parts: [{ type: "text", text: "旧沙箱的问题" }] },
              { id: "msg_a1", role: "assistant", time: { created: 2000 }, parts: [{ type: "text", text: "旧沙箱的答案" }] },
            ],
          },
        });
      }
      if (url.includes("/api/billing/session-usage")) return jsonResponse({ turns: [] });
      if (url.includes("/api/skills")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    await bootQueuedPrompt("prod-2", "oc_fresh", "排队后的新问题");

    render(
      <LocaleProvider>
        <OpencodeChat
          serverUrl="/api/opencode"
          sessionId="oc_fresh"
          productSessionId="prod-2"
          workspaceId="ws-1"
          locale="zh"
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("旧沙箱的问题")).toBeTruthy();
      expect(screen.getByText("旧沙箱的答案")).toBeTruthy();
      expect(screen.getByText("排队后的新问题")).toBeTruthy();
      expect(screen.getByText("新沙箱的回复")).toBeTruthy();
    });
  });

  it("shows a subtle dismissible context-bridged notice when rebuilt from L1 history", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/opencode/api/event")) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("/api/opencode/api/session/oc_bridged/message")) {
        return jsonResponse({ data: [] });
      }
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-3")) {
        return jsonResponse({
          id: "prod-3",
          name: "Bridged",
          createdAt: "2026-12-24T09:00:00.000Z",
          messages: [{ id: "m1", role: "user", text: "Hello" }],
        });
      }
      if (url.includes("/api/billing/session-usage")) return jsonResponse({ turns: [] });
      if (url.includes("/api/skills")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <LocaleProvider>
        <OpencodeChat
          serverUrl="/api/opencode"
          sessionId="oc_bridged"
          productSessionId="prod-3"
          workspaceId="ws-1"
          locale="zh"
          contextBridged={true}
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("context-bridged-notice")).toBeTruthy();
    });
    expect(screen.getByTestId("context-bridged-notice").textContent).toContain("已从云端历史恢复对话上下文");

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByTestId("context-bridged-notice")).toBeNull();
  });

  it("never overwrites earlier sandbox round credits when a rebuilt sandbox settles round 3 (P0-1 / BUG-06)", async () => {
    let billingReads = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/opencode/api/event")) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("/api/opencode/api/session/oc_rebuilt/message")) {
        return jsonResponse({
          data: [
            { id: "msg_u3", role: "user", time: { created: 5000 }, parts: [{ type: "text", text: "第三轮" }] },
            {
              id: "msg_a3",
              role: "assistant",
              finish: "stop",
              sessionID: "oc_rebuilt",
              time: { created: 6000, completed: 6100 },
              tokens: { input: 1000, output: 200 },
              parts: [{ type: "text", text: "松石483：46" }],
            },
          ],
        });
      }
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-billing")) {
        return jsonResponse({
          id: "prod-billing",
          name: "75A",
          createdAt: "2026-12-24T09:00:00.000Z",
          messages: [],
          opencode: {
            version: 1,
            format: "opencode",
            exportedAt: "2026-12-24T09:30:00.000Z",
            messages: [
              { id: "msg_u1", role: "user", opencodeSessionId: "oc_old", time: { created: 1000 }, parts: [{ type: "text", text: "第一轮" }] },
              {
                id: "msg_a1",
                role: "assistant",
                opencodeSessionId: "oc_old",
                finish: "stop",
                time: { created: 2000, completed: 2100 },
                tokens: { input: 3500, output: 500 },
                parts: [{ type: "text", text: "A1收到" }],
              },
              { id: "msg_u2", role: "user", opencodeSessionId: "oc_old", time: { created: 3000 }, parts: [{ type: "text", text: "第二轮" }] },
              {
                id: "msg_a2",
                role: "assistant",
                opencodeSessionId: "oc_old",
                finish: "stop",
                time: { created: 4000, completed: 4100 },
                tokens: { input: 900, output: 100 },
                parts: [{ type: "text", text: "松石483：23" }],
              },
            ],
          },
        });
      }
      if (url.includes("/api/billing/session-usage")) {
        // A reload after completion can see only the old sandbox at first.
        if (++billingReads === 1) {
          return jsonResponse({ bySession: { oc_old: [{ credits: 0.1 }, { credits: 0.2 }] } });
        }
        return jsonResponse({
          turns: [{ sessionId: "oc_rebuilt", tokens: 8000, credits: 0.4, at: "2026-12-24T10:01:00Z" }],
          bySession: {
            oc_old: [
              { tokens: 1000, credits: 0.1, at: "2026-12-24T09:20:00Z" },
              { tokens: 4000, credits: 0.2, at: "2026-12-24T09:10:00Z" },
            ],
            oc_rebuilt: [
              { tokens: 8000, credits: 0.4, at: "2026-12-24T10:01:00Z" },
            ],
          },
        });
      }
      if (url.includes("/api/skills")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <LocaleProvider>
        <OpencodeChat
          serverUrl="/api/opencode"
          sessionId="oc_rebuilt"
          productSessionId="prod-billing"
          workspaceId="ws-1"
          locale="zh"
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("松石483：46")).toBeTruthy();
      expect(document.querySelectorAll(".oc-chat-usage").length).toBe(3);
    });
    const labels = Array.from(document.querySelectorAll(".oc-chat-usage")).map((el) => el.textContent?.trim());
    expect(labels).toEqual(["已消耗 0.2 算力", "已消耗 0.1 算力", "已消耗 0.1 算力"]);
    await waitFor(() => {
      expect(Array.from(document.querySelectorAll(".oc-chat-usage"), (el) => el.textContent?.trim()))
        .toEqual(["已消耗 0.2 算力", "已消耗 0.1 算力", "已消耗 0.4 算力"]);
    }, { timeout: 4000 });

    expect(document.querySelectorAll(".oc-chat-usage")[2].getAttribute("title"))
      .toBe(`${(8000).toLocaleString()} tokens · 按账单结算`);

    // Direct check: even when settledBySession only contains the new sandbox, old sandbox credits stay intact.
    const overlaid = applySettledCreditsBySession(
      [
        { id: "a1", role: "assistant", blocks: [], error: null, time: 1, opencodeSessionId: "oc_old", usage: { tokens: 4000, credits: 0.2 } },
        { id: "a2", role: "assistant", blocks: [], error: null, time: 2, opencodeSessionId: "oc_old", usage: { tokens: 1000, credits: 0.1 } },
        { id: "a3", role: "assistant", blocks: [], error: null, time: 3, opencodeSessionId: "oc_new", usage: { tokens: 1000, credits: 0.3 } },
      ],
      parseSettledUsageBySession({ turns: [{ credits: 0.1 }] }, "oc_new"),
      "oc_new",
    );
    expect(overlaid.map((m) => m.usage?.credits)).toEqual([0.2, 0.1, 0.1]);
    expect(overlaid[2].usage?.tokens).toBe(1000);
  });

  it("keeps ledger tokens paired with credits even when the rounded amount is unchanged", () => {
    const settled = parseSettledUsageBySession({ bySession: {
      old: [{ credits: 0.3, tokens: 5018 }, { credits: 0.1, tokens: 356 }],
    } });
    const messages = [120, 4677, 77].map((tokens, i) => ({
      id: String(i), role: "assistant" as const, blocks: [], error: null, time: i,
      opencodeSessionId: "old", usage: { tokens, credits: i === 1 ? 0.2 : 0.1 },
    }));
    const result = applySettledCreditsBySession(messages, settled);
    expect(result[0].usage).toEqual({ tokens: 356, credits: 0.1, settled: true });
    expect(result[1].usage).toEqual({ tokens: 5018, credits: 0.3, settled: true });
    expect(result[2]).toBe(messages[2]);
  });

  it("reloads the final COS export after the host finishes releasing, preserving the draft", async () => {
    const detail = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: "q", role: "user", text: "旧快照" }] }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: "q", role: "user", text: "旧快照" },
        { id: "a", type: "assistant", content: [{ type: "text", text: "停止前的部分正文" }] },
        { id: "i", type: "idle", outcome: "interrupted" },
      ] }));
    vi.stubGlobal("fetch", (input: string | URL | Request) =>
      String(input).includes("/agent-sessions/prod-release") ? detail() : Promise.resolve(jsonResponse([])));
    const view = (hostState: "releasing" | "none") => (
      <LocaleProvider>
        <ColdHistoryView
          workspaceId="ws-1" sessionId="prod-release" locale="zh" hostState={hostState}
          onSend={vi.fn()} onWake={vi.fn()}
        />
      </LocaleProvider>
    );
    const { rerender } = render(view("releasing"));
    await screen.findByText("旧快照");
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "下一条" } });
    rerender(view("none"));
    await screen.findByText("停止前的部分正文");
    expect(screen.getByRole("button", { name: "继续生成" })).toBeTruthy();
    expect(document.querySelector(".oc-chat-followups")).toBeNull();
    expect(screen.getByTestId("oc-chat-interrupted-mark")).toBeTruthy();
    expect((screen.getByTestId("cold-composer-input") as HTMLTextAreaElement).value).toBe("下一条");
    expect(detail).toHaveBeenCalledTimes(2);
  });

  it("does not mark a completed reply as stopped during the quiet window or an idle interrupt", async () => {
    let stop: (() => Promise<void>) | null = null;
    const bind = (fn: typeof stop) => { stop = fn; };
    const now = Date.now();
    sessionStorage.setItem("innoscale:active-turn:ses_completed", String(now));
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/interrupt")) return jsonResponse({ interrupted: false });
      if (url.includes("/ses_completed/message")) return jsonResponse({ data: [
        { id: "q", type: "user", text: "提问", time: { created: now } },
        { id: "a", type: "assistant", finish: "stop", time: { created: now, completed: now + 1 },
          content: [{ type: "text", text: "已完成的回答" }] },
      ] });
      return jsonResponse({ messages: [] });
    });
    render(
      <LocaleProvider>
        <OpencodeChat
          serverUrl="/api/opencode" sessionId="ses_completed" productSessionId="prod-completed"
          workspaceId="ws-1" locale="zh" onGatewaySignal={vi.fn()} onBindStop={bind}
        />
      </LocaleProvider>,
    );
    await screen.findByText("已完成的回答");
    expect(screen.queryByText("正在生成回答…")).toBeNull();
    expect(sessionStorage.getItem("innoscale:active-turn:ses_completed")).toBeNull();
    expect(document.querySelector(".oc-chat-stop")).toBeNull();
    expect(stop).toBeTypeOf("function");
    await act(async () => { await stop!(); });
    expect(screen.queryByTestId("oc-chat-interrupted-mark")).toBeNull();
    expect(screen.queryByText("已停止生成")).toBeNull();
    expect(screen.getByRole("button", { name: "整理成表格" })).toBeTruthy();
  });

  it("persists interrupted terminal state instead of labeling aborted replies as 结论 (P0-2 / BUG-05)", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-stop")) {
        return jsonResponse({
          id: "prod-stop",
          name: "75D",
          createdAt: "2026-12-24T09:00:00.000Z",
          messages: [],
          opencode: {
            version: 1,
            format: "opencode",
            exportedAt: "2026-12-24T09:30:00.000Z",
            messages: [
              { id: "u1", role: "user", time: { created: 1000 }, parts: [{ type: "text", text: "列出20个几何图形" }] },
              {
                id: "a1",
                role: "assistant",
                finish: "error",
                error: { type: "aborted", message: "Step interrupted" },
                time: { created: 2000, completed: 2500 },
                tokens: { input: 500, output: 100 },
                parts: [{ type: "text", text: "1. 圆形\n2. 三角形" }],
              },
            ],
          },
        });
      }
      if (url.includes("/api/billing/session-usage")) return jsonResponse({ turns: [] });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <LocaleProvider>
        <ColdHistoryView
          workspaceId="ws-1"
          sessionId="prod-stop"
          sessionName="75D"
          locale="zh"
          hostState="none"
          onSend={vi.fn()}
          onWake={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("oc-chat-interrupted-mark")).toBeTruthy();
    });
    expect(screen.getByTestId("oc-chat-interrupted-mark").textContent).toContain("已停止生成");
    expect(document.querySelector(".oc-chat-followups")).toBeNull();
    expect(screen.getByRole("button", { name: "继续生成" })).toBeTruthy();
    expect(document.querySelector(".oc-chat-conclusion-mark")).toBeNull();
    expect(document.querySelector(".oc-chat-error")).toBeNull();
    expect(document.querySelector(".oc-chat-usage")).toBeNull();
  });

  it("marks mid-turn crashed L1 snapshots (no terminal finish / running tool) as interrupted instead of 结论 (P2-2 / T19)", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-crash")) {
        return jsonResponse({
          id: "prod-crash",
          name: "T19-KillRecover",
          createdAt: "2026-12-25T05:00:00.000Z",
          messages: [],
          opencode: {
            version: 1,
            format: "opencode",
            syncedAt: "2026-12-25T05:01:00.000Z",
            messages: [
              { id: "u1", role: "user", opencodeSessionId: "ses_dead", time: { created: 1000 }, parts: [{ type: "text", text: "两步任务" }] },
              {
                id: "a1_step1",
                role: "assistant",
                opencodeSessionId: "ses_dead",
                finish: "tool-calls",
                time: { created: 2000, completed: 2500 },
                parts: [
                  {
                    type: "tool",
                    name: "bash",
                    state: {
                      status: "completed",
                      input: { command: "echo STEP1_SAVED_991" },
                      content: [{ text: "STEP1_SAVED_991" }],
                    },
                  },
                  { type: "text", text: "第一步结果已获得：STEP1_SAVED_991" },
                ],
              },
              {
                id: "a1_step2",
                role: "assistant",
                opencodeSessionId: "ses_dead",
                time: { created: 3000 },
                parts: [
                  {
                    type: "tool",
                    name: "bash",
                    state: {
                      status: "running",
                      input: { command: "sleep 45 && echo STEP2_END" },
                    },
                  },
                ],
              },
            ],
          },
        });
      }
      if (url.includes("/api/billing/session-usage")) return jsonResponse({ turns: [] });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <LocaleProvider>
        <ColdHistoryView
          workspaceId="ws-1"
          sessionId="prod-crash"
          sessionName="T19-KillRecover"
          locale="zh"
          hostState="none"
          onSend={vi.fn()}
          onWake={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("oc-chat-interrupted-mark")).toBeTruthy();
    });
    expect(document.body.textContent).toContain("STEP1_SAVED_991");
    expect(document.querySelector(".oc-chat-conclusion-mark")).toBeNull();
    expect(document.querySelector(".oc-chat-step-tool.is-running")).toBeNull();
  });

  it("shows history error with retry instead of welcome hero when history fetch fails (P0-3 / BUG-02)", async () => {
    let failHistory = true;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-err")) {
        if (failHistory) return new Response("Internal error", { status: 500 });
        return jsonResponse({
          id: "prod-err",
          name: "75B 独立测试",
          createdAt: "2026-12-24T09:00:00.000Z",
          messages: [{ id: "u1", role: "user", text: "原始提问内容" }],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <LocaleProvider>
        <ColdHistoryView
          workspaceId="ws-1"
          sessionId="prod-err"
          sessionName="75B 独立测试"
          locale="zh"
          hostState="none"
          onSend={vi.fn()}
          onWake={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("chat-history-error")).toBeTruthy();
    });
    expect(document.querySelector(".oc-chat-empty")).toBeNull();

    failHistory = false;
    fireEvent.click(screen.getByTestId("chat-history-retry"));
    await waitFor(() => {
      expect(screen.getByText("原始提问内容")).toBeTruthy();
    });
    expect(screen.queryByTestId("chat-history-error")).toBeNull();
  });

  it("persists unsent composer draft across unmount/remount and clears on send (P1-1 / BUG-03)", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: "prod-draft", name: "新对话", messages: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const onSend = vi.fn();

    const first = render(
      <LocaleProvider>
        <ColdHistoryView
          workspaceId="ws-1"
          sessionId="prod-draft"
          locale="zh"
          hostState="none"
          onSend={onSend}
          onWake={vi.fn()}
        />
      </LocaleProvider>,
    );

    const box1 = await screen.findByTestId("cold-composer-input");
    fireEvent.change(box1, { target: { value: "未发送草稿A75" } });
    first.unmount();

    render(
      <LocaleProvider>
        <ColdHistoryView
          workspaceId="ws-1"
          sessionId="prod-draft"
          locale="zh"
          hostState="none"
          onSend={onSend}
          onWake={vi.fn()}
        />
      </LocaleProvider>,
    );

    const box2 = await screen.findByTestId("cold-composer-input") as HTMLTextAreaElement;
    expect(box2.value).toBe("未发送草稿A75");

    fireEvent.click(screen.getByTestId("cold-send-btn"));
    expect(onSend).toHaveBeenCalledWith("未发送草稿A75");
    expect(box2.value).toBe("");
  });

  it("allows an immediate consecutive turn after a fast (<12s) reply settles without falsely triggering Steer", async () => {
    const promptCalls: string[] = [];
    let messagesPayload: unknown[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/prompt")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        promptCalls.push(body.text ?? "");
        const now = Date.now();
        if (promptCalls.length === 1) {
          messagesPayload = [
            { id: "u1", role: "user", time: { created: now }, parts: [{ type: "text", text: "第一轮" }] },
            {
              id: "a1",
              role: "assistant",
              finish: "stop",
              time: { created: now + 5, completed: now + 10 },
              parts: [{ type: "text", text: "已记住 OMEGA-204" }],
            },
          ];
        } else {
          messagesPayload = [
            ...messagesPayload,
            { id: "u2", role: "user", time: { created: now }, parts: [{ type: "text", text: "第二轮" }] },
            {
              id: "a2",
              role: "assistant",
              finish: "stop",
              time: { created: now + 5, completed: now + 10 },
              parts: [{ type: "text", text: "R2_OK" }],
            },
          ];
        }
        return jsonResponse({ id: `msg_${promptCalls.length}` });
      }
      if (url.includes("/api/opencode/api/event")) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("/api/opencode/api/session/oc_fast/message")) {
        return jsonResponse({ data: messagesPayload });
      }
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-fast")) {
        return jsonResponse({ id: "prod-fast", name: "Fast", createdAt: "2026-12-25T05:00:00Z", messages: [] });
      }
      if (url.includes("/api/billing/session-usage")) return jsonResponse({ turns: [] });
      if (url.includes("/api/skills")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <LocaleProvider>
        <OpencodeChat
          serverUrl="/api/opencode"
          sessionId="oc_fast"
          productSessionId="prod-fast"
          workspaceId="ws-1"
          locale="zh"
          hostRunning={true}
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );

    const textarea = await screen.findByLabelText("输入消息");
    fireEvent.change(textarea, { target: { value: "第一轮" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    // Wait for Round 1 to settle (QUIET_MS=3500 + poll=2000 -> ~6s, strictly < 12s recentSend window)
    await waitFor(
      () => {
        expect(screen.getByText("已记住 OMEGA-204")).toBeTruthy();
        expect(document.querySelector(".oc-chat-actionbar")).toBeTruthy();
        expect(document.querySelector(".oc-chat-conclusion-mark")?.textContent).toBe("结论");
      },
      { timeout: 10000 },
    );

    // Immediately send Round 2 (still well within 12s of Round 1)
    fireEvent.change(textarea, { target: { value: "第二轮" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(screen.queryByTestId("oc-steer-confirm")).toBeNull();
    await waitFor(() => {
      expect(promptCalls).toEqual(["第一轮", "第二轮"]);
    });
  }, 15000);

  it("preserves OpenCode v2.4 idle(outcome=interrupted) turns across live reload and cold L1 reload even when stopped during early reasoning (P0-2 / T13)", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-stop-v24")) {
        return jsonResponse({
          id: "prod-stop-v24",
          name: "T13-StopPersist",
          createdAt: "2026-12-25T05:47:41.342Z",
          messages: [],
          opencode: {
            version: 1,
            format: "opencode",
            syncedAt: "2026-12-25T05:47:57.084Z",
            messages: [
              {
                id: "msg_u1",
                type: "user",
                opencodeSessionId: "ses_v24",
                text: "先介绍圆形定义，再运行 sleep",
                time: { created: 1798177668098 },
              },
              {
                id: "msg_a1",
                type: "assistant",
                opencodeSessionId: "ses_v24",
                content: [{ type: "reasoning", text: "", time: { created: 1798177669943 } }],
                time: { created: 1798177668149, firstToken: 1798177669940 },
              },
              {
                id: "msg_idle1",
                type: "idle",
                outcome: "interrupted",
                opencodeSessionId: "ses_v24",
                time: { created: 1798177674739 },
              },
            ],
          },
        });
      }
      if (url.includes("/api/opencode/api/event")) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("/api/opencode/api/session/ses_v24_partial/message")) {
        return jsonResponse({
          data: [
            { id: "u1", type: "user", text: "列出几何图形", time: { created: 1000 } },
            {
              id: "a1",
              type: "assistant",
              content: [{ type: "text", text: "1. 圆形是平面上到定点距离相等的点集" }],
              time: { created: 2000 },
            },
            { id: "i1", type: "idle", outcome: "interrupted", time: { created: 3000 } },
          ],
        });
      }
      if (url.includes("/api/workspaces/ws-1/agent-sessions/prod-stop-partial")) {
        return jsonResponse({ id: "prod-stop-partial", name: "T13-Partial", messages: [] });
      }
      if (url.includes("/api/billing/session-usage")) return jsonResponse({ turns: [] });
      if (url.includes("/api/skills")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. Cold L1 view with empty-reasoning assistant + idle(outcome="interrupted")
    const cold = render(
      <LocaleProvider>
        <ColdHistoryView
          workspaceId="ws-1"
          sessionId="prod-stop-v24"
          sessionName="T13-StopPersist"
          locale="zh"
          hostState="none"
          onSend={vi.fn()}
          onWake={vi.fn()}
        />
      </LocaleProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("oc-chat-interrupted-mark")).toBeTruthy();
    });
    expect(document.querySelector(".oc-chat-conclusion-mark")).toBeNull();
    expect(document.querySelector(".oc-chat-error")).toBeNull();
    cold.unmount();

    // 2. Live OpencodeChat view with partial prose + idle(outcome="interrupted")
    render(
      <LocaleProvider>
        <OpencodeChat
          serverUrl="/api/opencode"
          sessionId="ses_v24_partial"
          productSessionId="prod-stop-partial"
          workspaceId="ws-1"
          locale="zh"
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText(/圆形是平面上到定点距离相等的点集/)).toBeTruthy();
      expect(screen.getByTestId("oc-chat-interrupted-mark")).toBeTruthy();
    });
    expect(document.querySelector(".oc-chat-conclusion-mark")).toBeNull();
    expect(document.querySelector(".oc-chat-usage")).toBeNull();
  });
});

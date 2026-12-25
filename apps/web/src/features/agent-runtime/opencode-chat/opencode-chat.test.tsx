import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentRuntimeApi, AgentRuntimeInfo } from "@/api/opencode-runtime";
import { LOCALE_COOKIE } from "@/i18n";
import { LocaleProvider } from "@/i18n/locale-provider";
import { clearAllBackgroundLaunches, startBackgroundLaunch } from "../background-launches";
import { OpencodeChat } from "./opencode-chat";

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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.cookie = `${LOCALE_COOKIE}=zh; path=/`;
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
});

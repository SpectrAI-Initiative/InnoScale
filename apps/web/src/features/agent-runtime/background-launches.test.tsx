import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import {
  AgentRuntimeError,
  type AgentRuntimeApi,
  type AgentRuntimeInfo,
} from "@/api/opencode-runtime";
import type { HostOverview } from "@/api/sandbox-hosts";
import type { AgentRuntimeConfig } from "@/api/runtime-config";
import { LOCALE_COOKIE } from "@/i18n";
import { LocaleProvider } from "@/i18n/locale-provider";
import { AgentRuntimeProvider } from "./agent-runtime-provider";
import { AgentRuntimeView } from "./agent-runtime-view";
import {
  advanceQueuedLaunches,
  clearAllBackgroundLaunches,
  clearBackgroundLaunch,
  getQueuePosition,
  hasActiveBackgroundLaunches,
  hasHandingOffBackgroundLaunch,
  hasPendingServerEnqueue,
  hasQueuedBackgroundLaunch,
  hasStartingBackgroundLaunch,
} from "./background-launches";
import { HostOverviewProvider } from "./host-overview";

const CONFIG: AgentRuntimeConfig = {
  agentRuntime: "opencode",
  opencodeGatewayBaseUrl: "/api/opencode",
  opencodeAppBaseUrl: "/opencode-app",
  activePin: "2.4.3",
  source: "build",
  warning: null,
};

function coldInfo(sessionId: string): AgentRuntimeInfo {
  return {
    productSessionId: sessionId,
    opencodeSessionId: null,
    runtimePin: "2.4.3",
    gatewayBaseUrl: "/api/opencode",
    state: "cold",
    progress: null,
    error: null,
    billing: null,
    host: { state: "none", lastActiveAt: null },
  };
}

function readyInfo(sessionId: string, ocId: string): AgentRuntimeInfo {
  return {
    productSessionId: sessionId,
    opencodeSessionId: ocId,
    runtimePin: "2.4.3",
    gatewayBaseUrl: "/api/opencode",
    state: "ready",
    progress: null,
    error: null,
    billing: null,
    host: { state: "idle", lastActiveAt: "2026-12-24T09:45:00.000Z" },
  };
}

function quotaRefusal() {
  return new AgentRuntimeError("quota_exceeded", "Sandbox quota exceeded", 429, "/runtime", {
    quota: {
      limit: 2,
      active: [
        { productSessionId: "ses-a", name: "会话 A", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z" },
        { productSessionId: "ses-x", name: "会话 X", state: "running", lastActiveAt: "2026-12-24T09:44:30.000Z" },
      ],
    },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("background cold-launch across session switching", () => {
  afterEach(() => {
    cleanup();
    clearAllBackgroundLaunches();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
    window.localStorage.clear();
    document.cookie = `${LOCALE_COOKIE}=zh; path=/`;
  });

  function renderApp(options: {
    sessionId: string;
    api: AgentRuntimeApi;
    fetchOverview: () => Promise<HostOverview>;
    onFirstPrompt?: (text: string, productSessionId?: string) => void;
  }) {
    const view = render(
      <MemoryRouter>
        <LocaleProvider>
          <HostOverviewProvider fetchOverview={options.fetchOverview}>
            <AgentRuntimeProvider config={CONFIG} runtimeApi={options.api} appLoader={vi.fn()}>
              <AgentRuntimeView
                workspaceId="ws-1"
                sessionId={options.sessionId}
                onFirstPrompt={options.onFirstPrompt}
              />
            </AgentRuntimeProvider>
          </HostOverviewProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );
    return {
      ...view,
      switchTo(nextSessionId: string) {
        view.rerender(
          <MemoryRouter>
            <LocaleProvider>
              <HostOverviewProvider fetchOverview={options.fetchOverview}>
                <AgentRuntimeProvider config={CONFIG} runtimeApi={options.api} appLoader={vi.fn()}>
                  <AgentRuntimeView
                    workspaceId="ws-1"
                    sessionId={nextSessionId}
                    onFirstPrompt={options.onFirstPrompt}
                  />
                </AgentRuntimeProvider>
              </HostOverviewProvider>
            </LocaleProvider>
          </MemoryRouter>,
        );
      },
    };
  }

  it("keeps booting B and posts its prompt + auto-titles B even if the user switched to C mid-boot", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pendingContinue = deferred<AgentRuntimeInfo>();
    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockReturnValueOnce(pendingContinue.promise);
    const openFn = vi.fn<AgentRuntimeApi["open"]>(async (_ws, id) => coldInfo(id));
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(coldInfo("ses-b")),
      open: openFn,
      continue: continueFn,
    };
    const onFirstPrompt = vi.fn();
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 2,
      activeCount: 1,
      hosts: [{ productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true }],
    }));

    const app = renderApp({ sessionId: "ses-b", api, fetchOverview, onFirstPrompt });
    expect(await screen.findByTestId("cold-composer-input")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "帮我调研蛋白质折叠" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    expect(await screen.findByTestId("starting-footer")).toHaveTextContent("正在启动主机，就绪后将自动发送消息");
    expect(screen.queryByTestId("agent-runtime-card")).toBeNull();
    expect(screen.getByTestId("cold-history")).toHaveAttribute("data-host-state", "starting");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("帮我调研蛋白质折叠");
    expect(screen.getByTestId("cold-starting-status")).toHaveTextContent("正在准备环境");
    expect(hasStartingBackgroundLaunch("ses-b")).toBe(true);

    // Switch immediately to C while B is still booting.
    app.switchTo("ses-c");
    expect(await screen.findByTestId("cold-history")).toHaveAttribute("data-host-state", "none");
    expect(hasStartingBackgroundLaunch("ses-b")).toBe(true);

    // B's continue finishes in the background while the user is still viewing C.
    await act(async () => {
      pendingContinue.resolve(readyInfo("ses-b", "oc_ses-b"));
      await Promise.resolve();
    });

    await waitFor(() => {
      const promptCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/session/oc_ses-b/prompt"));
      expect(promptCalls).toHaveLength(1);
      const [, init] = promptCalls[0] as [string, RequestInit];
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>)["x-innoscale-session"]).toBe("ses-b");
      expect(JSON.parse(String(init.body))).toEqual({ text: "帮我调研蛋白质折叠" });
    });

    expect(window.sessionStorage.getItem("innoscale:active-turn:oc_ses-b")).toBeTruthy();
    expect(onFirstPrompt).toHaveBeenCalledWith("帮我调研蛋白质折叠", "ses-b");
    expect(hasStartingBackgroundLaunch("ses-b")).toBe(false);
  });

  it("resumes showing the boot screen when switching back to B mid-boot and sends the prompt only once", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pendingContinue = deferred<AgentRuntimeInfo>();
    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockReturnValueOnce(pendingContinue.promise);
    const openFn = vi.fn<AgentRuntimeApi["open"]>(async (_ws, id) => coldInfo(id));
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo("ses-b", "oc_ses-b")),
      open: openFn,
      continue: continueFn,
    };
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({ limit: 2, activeCount: 0, hosts: [] }));

    const app = renderApp({ sessionId: "ses-b", api, fetchOverview });
    await screen.findByTestId("cold-composer-input");

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "只发一次的提问" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await screen.findByTestId("starting-footer");
    expect(openFn).toHaveBeenCalledTimes(1);

    // Switch to C, then back to B while continue is still in flight.
    app.switchTo("ses-c");
    await screen.findByTestId("cold-history");
    expect(openFn).toHaveBeenCalledTimes(2);

    app.switchTo("ses-b");
    // B jumps straight back to the inline starting view without re-calling open() as cold.
    expect(await screen.findByTestId("starting-footer")).toHaveTextContent("正在启动主机，就绪后将自动发送消息");
    expect(screen.queryByTestId("agent-runtime-card")).toBeNull();
    expect(screen.getByTestId("cold-history")).toHaveAttribute("data-host-state", "starting");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("只发一次的提问");
    expect(openFn).toHaveBeenCalledTimes(2);

    await act(async () => {
      pendingContinue.resolve(readyInfo("ses-b", "oc_ses-b"));
      await Promise.resolve();
    });

    const chat = await screen.findByTestId("opencode-chat");
    expect(chat).toHaveTextContent("只发一次的提问");
    expect(screen.queryByText(/正在打开/)).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const promptCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/session/oc_ses-b/prompt"));
    expect(promptCalls).toHaveLength(1);
  });

  it("marks B queued across session switches when hitting 429 and auto-sends its prompt even while viewing C", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let aState: "running" | "idle" = "running";
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 2,
      activeCount: 2,
      hosts: [
        { productSessionId: "ses-a", workspaceId: "ws-1", state: aState, lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true },
        { productSessionId: "ses-x", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:30.000Z", readyAt: null, holdsSlot: true },
      ],
    }));

    const pendingFirst = deferred<AgentRuntimeInfo>();
    const continueFn = vi
      .fn<AgentRuntimeApi["continue"]>()
      .mockReturnValueOnce(pendingFirst.promise)
      .mockResolvedValueOnce(readyInfo("ses-b", "oc_ses-b"));
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo("ses-b", "oc_ses-b")),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: continueFn,
    };

    const app = renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "排队后自动发送的问题" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    // Switch to C before B hits 429.
    app.switchTo("ses-c");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    await act(async () => {
      pendingFirst.reject(quotaRefusal());
      await Promise.resolve();
    });

    // While still on C, the background launch store reflects B as queued for the sidebar icon.
    expect(hasQueuedBackgroundLaunch("ses-b")).toBe(true);
    expect(hasStartingBackgroundLaunch("ses-b")).toBe(false);

    // Switch back to B: sees the inline queued view (not a full-screen card) with prompt + bottom footer.
    app.switchTo("ses-b");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.queryByTestId("agent-runtime-card")).toBeNull();
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("排队后自动发送的问题");
    expect(screen.getByTestId("quota-auto-waiting")).toBeInTheDocument();

    // Switch back to C again before host A turns idle: B STILL auto-resumes from queue in the background!
    app.switchTo("ses-c");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    aState = "idle";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });

    expect(continueFn).toHaveBeenCalledTimes(2);
    expect(hasQueuedBackgroundLaunch("ses-b")).toBe(false);
    const promptCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/session/oc_ses-b/prompt"));
    expect(promptCalls).toHaveLength(1);
    const [, init] = promptCalls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ text: "排队后自动发送的问题" });
  });

  it("appends follow-up input while starting without restarting continue", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pendingContinue = deferred<AgentRuntimeInfo>();
    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockReturnValueOnce(pendingContinue.promise);
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo("ses-b", "oc_ses-b")),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: continueFn,
    };
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({ limit: 2, activeCount: 0, hosts: [] }));

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await screen.findByTestId("cold-composer-input");

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "第一句" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await screen.findByTestId("cold-starting-status");

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "补充一句" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));

    expect(continueFn).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("第一句");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("补充一句");

    await act(async () => {
      pendingContinue.resolve(readyInfo("ses-b", "oc_ses-b"));
      await Promise.resolve();
    });

    await waitFor(() => {
      const promptCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/session/oc_ses-b/prompt"));
      expect(promptCalls).toHaveLength(1);
      const [, init] = promptCalls[0] as [string, RequestInit];
      expect(JSON.parse(String(init.body))).toEqual({ text: "第一句\n补充一句" });
    });
  });

  it("promotes queued sessions strictly one-by-one in FIFO order without letting later sessions race or preempt a handing-off host", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let hostsList: HostOverview["hosts"] = [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true },
      { productSessionId: "ses-x", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:30.000Z", readyAt: null, holdsSlot: true },
    ];
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 2,
      activeCount: hostsList.filter((h) => h.holdsSlot).length,
      hosts: hostsList,
    }));

    const q1Boot = deferred<AgentRuntimeInfo>();
    const q2Boot = deferred<AgentRuntimeInfo>();
    const continueFn = vi
      .fn<AgentRuntimeApi["continue"]>()
      .mockRejectedValueOnce(quotaRefusal())
      .mockReturnValueOnce(q1Boot.promise)
      .mockReturnValueOnce(q2Boot.promise);
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => coldInfo(id)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: continueFn,
    };

    // 1. Submit Q1 -> hits 429 -> position 1/1.
    const app = renderApp({ sessionId: "ses-q1", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "排队问题 1" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(continueFn).toHaveBeenCalledTimes(1);
    expect(getQueuePosition("ws-1", "ses-q1", api)).toEqual({ position: 1, total: 1 });

    // 2. Submit Q2 -> queued behind Q1 without calling continue; position 2/2.
    app.switchTo("ses-q2");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "排队问题 2" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(continueFn).toHaveBeenCalledTimes(1);
    expect(getQueuePosition("ws-1", "ses-q2", api)).toEqual({ position: 2, total: 2 });
    expect(screen.getByTestId("quota-footer")).toHaveTextContent("第 2/2 位");

    // 3. Submit Q3 -> queued behind Q2 without calling continue; position 3/3.
    app.switchTo("ses-q3");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "排队问题 3" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(continueFn).toHaveBeenCalledTimes(1);
    expect(getQueuePosition("ws-1", "ses-q3", api)).toEqual({ position: 3, total: 3 });
    expect(screen.getByTestId("quota-footer")).toHaveTextContent("第 3/3 位");

    // 4. Host ses-a turns idle while the user is still viewing Q3: ONLY Q1 promotes (no stampede / no cutting in line).
    hostsList = [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: "idle", lastActiveAt: "2026-12-24T09:45:00.000Z", readyAt: null, holdsSlot: true },
      { productSessionId: "ses-x", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:30.000Z", readyAt: null, holdsSlot: true },
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(continueFn).toHaveBeenCalledTimes(2);
    expect(continueFn).toHaveBeenLastCalledWith("ws-1", "ses-q1", expect.any(Object));
    expect(hasStartingBackgroundLaunch("ses-q1")).toBe(true);
    expect(hasQueuedBackgroundLaunch("ses-q2")).toBe(true);
    expect(hasQueuedBackgroundLaunch("ses-q3")).toBe(true);
    expect(getQueuePosition("ws-1", "ses-q2", api)).toEqual({ position: 1, total: 2 });
    expect(getQueuePosition("ws-1", "ses-q3", api)).toEqual({ position: 2, total: 2 });

    // Another poll while Q1 is still starting must NOT start Q2 or Q3.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(continueFn).toHaveBeenCalledTimes(2);

    // 5. Q1 finishes booting and dispatches /prompt (enters post-boot handoff protection).
    // Even before Gateway markBusy marks Q1 running (overview momentarily shows Q1 idle), Q2 must NOT preempt Q1.
    hostsList = [
      { productSessionId: "ses-q1", workspaceId: "ws-1", state: "idle", lastActiveAt: "2026-12-24T09:46:00.000Z", readyAt: null, holdsSlot: true },
      { productSessionId: "ses-x", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:30.000Z", readyAt: null, holdsSlot: true },
    ];
    await act(async () => {
      q1Boot.resolve(readyInfo("ses-q1", "oc_ses-q1"));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(continueFn).toHaveBeenCalledTimes(2);
    expect(hasQueuedBackgroundLaunch("ses-q2")).toBe(true);

    // 6. Now Q1 is running and ses-x finishes (idle) -> Q2 promotes strictly next, while Q3 stays queued.
    hostsList = [
      { productSessionId: "ses-q1", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:46:01.000Z", readyAt: null, holdsSlot: true },
      { productSessionId: "ses-x", workspaceId: "ws-1", state: "idle", lastActiveAt: "2026-12-24T09:46:02.000Z", readyAt: null, holdsSlot: true },
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(continueFn).toHaveBeenCalledTimes(3);
    expect(continueFn).toHaveBeenLastCalledWith("ws-1", "ses-q2", expect.any(Object));
    expect(hasStartingBackgroundLaunch("ses-q2")).toBe(true);
    expect(hasQueuedBackgroundLaunch("ses-q3")).toBe(true);
    expect(getQueuePosition("ws-1", "ses-q3", api)).toEqual({ position: 1, total: 1 });
  });

  it("moves a starting launch with a pending prompt directly to optimistic running without flashing bound", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pendingContinue = deferred<AgentRuntimeInfo>();
    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockReturnValueOnce(pendingContinue.promise);
    const openFn = vi.fn<AgentRuntimeApi["open"]>(async (_ws, id) => coldInfo(id));
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo("ses-b", "oc_ses-b")),
      open: openFn,
      continue: continueFn,
    };
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 2,
      activeCount: 1,
      hosts: [{ productSessionId: "ses-b", workspaceId: "ws-1", state: "starting", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true }],
    }));

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "直接进 running" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByTestId("starting-footer")).toBeInTheDocument();
    expect(hasStartingBackgroundLaunch("ses-b")).toBe(true);
    expect(hasHandingOffBackgroundLaunch("ses-b")).toBe(false);

    // Boot completes with pending prompt: immediately leaves starting and enters handing-off (running),
    // skipping idle/bound even before Gateway markBusy lands in overview.
    await act(async () => {
      pendingContinue.resolve(readyInfo("ses-b", "oc_ses-b"));
      await Promise.resolve();
    });
    expect(hasStartingBackgroundLaunch("ses-b")).toBe(false);
    expect(hasHandingOffBackgroundLaunch("ses-b")).toBe(true);

    // Once overview observes server-side `running`, the optimistic handoff marker clears cleanly.
    act(() => {
      advanceQueuedLaunches({
        limit: 2,
        activeCount: 1,
        hosts: [{ productSessionId: "ses-b", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:45:00.000Z", readyAt: "2026-12-24T09:45:00.000Z", holdsSlot: true }],
      });
    });
    expect(hasHandingOffBackgroundLaunch("ses-b")).toBe(false);
  });

  it("retries once on 502 during prompt dispatch and restores prompt into cold composer on persistent failure", async () => {
    vi.useFakeTimers();
    let promptAttempts = 0;
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("/prompt")) {
        promptAttempts += 1;
        return new Response(JSON.stringify({ error: "Agent runtime is unavailable" }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const pendingContinue = deferred<AgentRuntimeInfo>();
    let sandboxAlive = true;
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => (sandboxAlive ? readyInfo(id, `oc_${id}`) : coldInfo(id))),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: vi.fn<AgentRuntimeApi["continue"]>().mockReturnValueOnce(pendingContinue.promise),
    };
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({ limit: 2, activeCount: 0, hosts: [] }));

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "千万别丢的提问" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    sandboxAlive = false;
    await act(async () => {
      pendingContinue.resolve(readyInfo("ses-b", "oc_ses-b"));
      await Promise.resolve();
    });
    expect(promptAttempts).toBe(1);

    // Retry delay is 600ms; second attempt fails and returns user to cold composer with prompt preserved.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(promptAttempts).toBe(2);
    expect(screen.getByTestId("cold-composer-input")).toHaveValue("千万别丢的提问");
  });

  it("re-acquires runtime once via continue when initial prompt hits 502/410 on a crashed container", async () => {
    vi.useFakeTimers();
    const promptUrls: string[] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes("/prompt")) {
        promptUrls.push(target);
        if (target.includes("oc_dead")) {
          const status = promptUrls.length === 1 ? 502 : 410;
          return new Response(JSON.stringify({ error: "stopped", code: "sandbox_stopped" }), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    let activeOcId = "oc_dead";
    const continueFn = vi
      .fn<AgentRuntimeApi["continue"]>()
      .mockResolvedValueOnce(readyInfo("ses-b", "oc_dead"))
      .mockImplementationOnce(async () => {
        activeOcId = "oc_fresh";
        return readyInfo("ses-b", "oc_fresh");
      });
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => readyInfo(id, activeOcId)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: continueFn,
    };
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({ limit: 2, activeCount: 0, hosts: [] }));

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "重建后重发" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(continueFn).toHaveBeenCalledTimes(2);
    expect(promptUrls.some((u) => u.includes("oc_dead"))).toBe(true);
    expect(promptUrls.some((u) => u.includes("oc_fresh/prompt"))).toBe(true);
    expect(window.sessionStorage.getItem("innoscale:active-turn:oc_fresh")).toBeTruthy();
    expect(window.sessionStorage.getItem("innoscale:active-turn:oc_dead")).toBeNull();
    expect(screen.getByTestId("opencode-chat")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/api/session/oc_fresh/message"))).toBe(true);
  });

  it("skips local queue promotion when overview.queue is active and hands off 429 to POST /api/sandbox/queue", async () => {
    vi.useFakeTimers();
    let queueItems: HostOverview["queue"] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/sandbox/queue") && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { workspaceId: string; sessionId: string; prompt?: string; reason?: string };
        const item = {
          productSessionId: parsed.sessionId,
          workspaceId: parsed.workspaceId,
          status: "queued" as const,
          reason: (parsed.reason ?? "user_quota") as "user_quota" | "platform_capacity",
          prompt: parsed.prompt ?? null,
          userPosition: 1,
          userTotal: 1,
          aheadCount: 0,
          createdAt: "2026-12-24T10:00:00.000Z",
        };
        queueItems = [item];
        return new Response(JSON.stringify({ created: true, item }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Overview initially shows 1/2 slots free so launch tries continue, then races into 429.
    const hostsList: HostOverview["hosts"] = [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true },
    ];
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 2,
      activeCount: hostsList.filter((h) => h.holdsSlot).length,
      hosts: hostsList,
      queue: queueItems,
    }));
    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockRejectedValueOnce(quotaRefusal());
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => coldInfo(id)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: continueFn,
    };

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "交给后端排队" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    const queuePosts = fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/api/sandbox/queue") && init?.method === "POST");
    expect(queuePosts).toHaveLength(1);
    expect(JSON.parse(String((queuePosts[0]?.[1] as RequestInit).body))).toEqual({
      workspaceId: "ws-1",
      sessionId: "ses-b",
      prompt: "交给后端排队",
      reason: "user_quota",
    });

    // Local background-launches entry should be cleaned up once server queue reflects ses-b.
    expect(hasQueuedBackgroundLaunch("ses-b")).toBe(false);
    expect(screen.getByTestId("cold-history")).toHaveAttribute("data-host-state", "queued");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("交给后端排队");

    // Even when a slot is free in hostsList, advanceQueuedLaunches must NOT call continue locally when overview.queue is active.
    advanceQueuedLaunches({ limit: 2, activeCount: 1, hosts: hostsList, queue: queueItems }, Date.now());
    expect(continueFn).toHaveBeenCalledTimes(1);
  });

  it("refreshes host overview ~350ms after cold /prompt kicks off even while a long turn stays open", async () => {
    vi.useFakeTimers();
    const pendingPrompt = deferred<Response>();
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes("/prompt")) return pendingPrompt.promise;
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({ limit: 2, activeCount: 0, hosts: [] }));
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => readyInfo(id, `oc_${id}`)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: vi.fn<AgentRuntimeApi["continue"]>().mockResolvedValueOnce(readyInfo("ses-b", "oc_ses-b")),
    };

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const overviewCallsBefore = fetchOverview.mock.calls.length;

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "长任务首轮提问" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(hasActiveBackgroundLaunches()).toBe(true);

    // After 350ms, overview refreshes even though POST /prompt is still pending!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(fetchOverview.mock.calls.length).toBeGreaterThan(overviewCallsBefore);

    await act(async () => {
      pendingPrompt.resolve(new Response(JSON.stringify({ id: "msg_1" }), { status: 200 }));
      await Promise.resolve();
    });
  });

  it.each([200, 404, 409, 503])("restores text only on confirmed cancellation during enqueue (%i)", async (status) => {
    vi.useFakeTimers();
    const enqueueGate = deferred<Response>();
    let queueItems: HostOverview["queue"] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/sandbox/queue") && init?.method === "POST") {
        return enqueueGate.promise;
      }
      if (target.includes("/api/sandbox/queue/ses-b") && init?.method === "DELETE") {
        if (status !== 200) return new Response(JSON.stringify({ code: "queue_submitting" }), { status });
        queueItems = [];
        return new Response(JSON.stringify({ cancelled: true, prompt: "取消中草稿" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const hostsList: HostOverview["hosts"] = [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true },
    ];
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 2,
      activeCount: hostsList.filter((h) => h.holdsSlot).length,
      hosts: hostsList,
      queue: queueItems,
    }));
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => coldInfo(id)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: vi.fn<AgentRuntimeApi["continue"]>().mockRejectedValueOnce(quotaRefusal()),
    };

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "取消中草稿" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    // POST /api/sandbox/queue is still pending while user clicks 取消排队.
    expect(screen.getByRole("button", { name: "取消排队" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消排队" }));
    expect(screen.getByTestId("cold-composer-input")).toHaveValue("");

    // No premature 404 DELETE while POST is still in flight.
    expect(fetchMock.mock.calls.filter(([u, i]) => String(u).includes("/api/sandbox/queue/") && i?.method === "DELETE")).toHaveLength(0);

    // Once POST resolves, background-launches automatically cleans up with DELETE.
    const createdItem = {
      productSessionId: "ses-b",
      workspaceId: "ws-1",
      status: "queued" as const,
      reason: "user_quota" as const,
      prompt: "取消中草稿",
      userPosition: 1,
      userTotal: 1,
      aheadCount: 0,
      createdAt: "2026-12-24T10:00:00.000Z",
    };
    queueItems = [createdItem];
    await act(async () => {
      enqueueGate.resolve(
        new Response(JSON.stringify({ created: true, item: createdItem }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    expect(fetchMock.mock.calls.filter(([u, i]) => String(u).includes("/api/sandbox/queue/ses-b") && i?.method === "DELETE")).toHaveLength(1);
    expect(queueItems).toHaveLength(status === 200 ? 0 : 1);
    expect(screen.getByTestId("cold-composer-input")).toHaveValue(status === 200 ? "取消中草稿" : "");
  });

  it.each(["success", "unavailable", "lost-response", "switched-away", "editing"])("preserves follow-ups during server queue handoff (%s)", async (scenario) => {
    vi.useFakeTimers();
    const enqueueGate = deferred<Response>();
    let queueItems: HostOverview["queue"] = [];
    const patchCalls: Array<{ prompt: string; mode?: string }> = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/sandbox/queue") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { prompt?: string };
        return enqueueGate.promise.then((res) => {
          queueItems = [
            {
              productSessionId: "ses-b",
              workspaceId: "ws-1",
              status: "queued",
              reason: "user_quota",
              prompt: body.prompt ?? null,
              userPosition: 1,
              userTotal: 1,
              aheadCount: 0,
              createdAt: "2026-12-24T10:00:00.000Z",
            },
          ];
          return res;
        });
      }
      if (target.includes("/api/sandbox/queue/ses-b") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}")) as { prompt: string; mode?: string };
        patchCalls.push(body);
        if (scenario === "unavailable" || scenario === "switched-away" || scenario === "editing") {
          return new Response("Service unavailable", { status: 503 });
        }
        if (queueItems[0]) {
          queueItems = [{ ...queueItems[0], prompt: body.prompt }];
        }
        if (scenario === "lost-response") throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({ item: queueItems[0] ?? null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const hostsList: HostOverview["hosts"] = [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true },
    ];
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 2,
      activeCount: hostsList.filter((h) => h.holdsSlot).length,
      hosts: hostsList,
      queue: queueItems,
    }));
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => coldInfo(id)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: vi.fn<AgentRuntimeApi["continue"]>().mockRejectedValueOnce(quotaRefusal()),
    };

    const view = renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "PART1" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    // While POST /api/sandbox/queue is still in flight, submit a follow-up prompt.
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "PART2" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    expect(fetchMock.mock.calls.filter(([u, i]) => String(u).endsWith("/api/sandbox/queue") && i?.method === "POST")).toHaveLength(1);

    if (scenario === "switched-away") view.switchTo("ses-c");
    if (scenario === "editing") fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "PART3" } });
    await act(async () => {
      enqueueGate.resolve(
        new Response(
          JSON.stringify({
            created: true,
            item: {
              productSessionId: "ses-b",
              workspaceId: "ws-1",
              status: "queued",
              reason: "user_quota",
              prompt: "PART1",
              userPosition: 1,
              userTotal: 1,
              aheadCount: 0,
              createdAt: "2026-12-24T10:00:00.000Z",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await vi.waitFor(() => expect(hasPendingServerEnqueue("ses-b")).toBe(false));
    });

    expect(patchCalls).toEqual([{ prompt: "PART1\nPART2", mode: "replace" }]);
    if (scenario === "switched-away") {
      expect(screen.getByTestId("cold-composer-input")).toHaveValue("");
      view.switchTo("ses-b");
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    }
    if (scenario === "unavailable" || scenario === "switched-away" || scenario === "editing") {
      expect(queueItems[0]?.prompt).toBe("PART1");
      expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("PART1");
      expect(screen.getByTestId("cold-composer-input")).toHaveValue(scenario === "editing" ? "PART2\nPART3" : "PART2");
      return;
    }
    expect(screen.getByTestId("cold-composer-input")).toHaveValue("");
    expect(queueItems[0]?.prompt).toBe("PART1\nPART2");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("PART1 PART2");
  });

  it("syncs follow-up prompts typed while post-enqueue overview refresh is in flight via PATCH mode=replace", async () => {
    vi.useFakeTimers();
    let queueItems: HostOverview["queue"] = [];
    const patchCalls: Array<{ prompt: string; mode?: string }> = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/sandbox/queue") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { prompt?: string };
        const created = {
          productSessionId: "ses-b",
          workspaceId: "ws-1",
          status: "queued" as const,
          reason: "user_quota" as const,
          prompt: body.prompt ?? null,
          userPosition: 1,
          userTotal: 1,
          aheadCount: 0,
          createdAt: "2026-12-24T10:00:00.000Z",
        };
        queueItems = [created];
        return new Response(JSON.stringify({ created: true, item: created }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (target.includes("/api/sandbox/queue/ses-b") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}")) as { prompt: string; mode?: string };
        patchCalls.push(body);
        if (queueItems[0]) {
          queueItems = [{ ...queueItems[0], prompt: body.prompt }];
        }
        return new Response(JSON.stringify({ item: queueItems[0] ?? null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const hostsList: HostOverview["hosts"] = [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true },
    ];
    let overviewCall = 0;
    const postEnqueueOverviewGate = deferred<HostOverview>();
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => {
      overviewCall += 1;
      if (overviewCall === 2) {
        return postEnqueueOverviewGate.promise;
      }
      return {
        limit: 2,
        activeCount: hostsList.filter((h) => h.holdsSlot).length,
        hosts: hostsList,
        queue: queueItems,
      };
    });
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => coldInfo(id)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: vi.fn<AgentRuntimeApi["continue"]>().mockRejectedValueOnce(quotaRefusal()),
    };

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    // Prompt 1 hits 429 and POST /api/sandbox/queue resolves immediately; post-enqueue refresh (#2) is still pending.
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "PART1" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(overviewCall).toBe(2);

    // While overview refresh #2 is still in flight, user submits follow-up PART2.
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "PART2" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    // Resolve overview refresh #2; finishServerEnqueue must notice PART2, PATCH mode=replace, and refresh again.
    await act(async () => {
      postEnqueueOverviewGate.resolve({
        limit: 2,
        activeCount: 1,
        hosts: hostsList,
        queue: queueItems,
      });
      await vi.waitFor(() => expect(hasPendingServerEnqueue("ses-b")).toBe(false));
    });

    expect(patchCalls).toEqual([{ prompt: "PART1\nPART2", mode: "replace" }]);
    expect(queueItems[0]?.prompt).toBe("PART1\nPART2");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("PART1 PART2");
  });

  it("does not call DELETE /api/sandbox/queue when clearBackgroundLaunch runs without waitPaused (session deleted) while onHostChanged is in flight", async () => {
    vi.useFakeTimers();
    let queueItems: HostOverview["queue"] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/sandbox/queue") && init?.method === "POST") {
        const created = {
          productSessionId: "ses-b",
          workspaceId: "ws-1",
          status: "queued" as const,
          reason: "user_quota" as const,
          prompt: "准备被删掉的对话",
          userPosition: 1,
          userTotal: 1,
          aheadCount: 0,
          createdAt: "2026-12-24T10:00:00.000Z",
        };
        queueItems = [created];
        return new Response(JSON.stringify({ created: true, item: created }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (target.includes("/api/sandbox/queue/ses-b") && init?.method === "DELETE") {
        return new Response(JSON.stringify({ error: "Queued session not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const hostsList: HostOverview["hosts"] = [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-24T09:44:00.000Z", readyAt: null, holdsSlot: true },
    ];
    let overviewCall = 0;
    const postEnqueueOverviewGate = deferred<HostOverview>();
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => {
      overviewCall += 1;
      if (overviewCall === 2) {
        return postEnqueueOverviewGate.promise;
      }
      return {
        limit: 2,
        activeCount: hostsList.filter((h) => h.holdsSlot).length,
        hosts: hostsList,
        queue: queueItems,
      };
    });
    const api: AgentRuntimeApi = {
      get: vi.fn(async (_ws, id) => coldInfo(id)),
      open: vi.fn(async (_ws, id) => coldInfo(id)),
      continue: vi.fn<AgentRuntimeApi["continue"]>().mockRejectedValueOnce(quotaRefusal()),
    };

    renderApp({ sessionId: "ses-b", api, fetchOverview });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "准备被删掉的对话" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(overviewCall).toBe(2);
    expect(hasPendingServerEnqueue("ses-b")).toBe(true);

    // Simulate closing/deleting the session via workspace-screen without setting waitPaused.
    act(() => {
      queueItems = [];
      clearBackgroundLaunch("ws-1", "ses-b");
    });

    await act(async () => {
      postEnqueueOverviewGate.resolve({
        limit: 2,
        activeCount: 1,
        hosts: hostsList,
        queue: queueItems,
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    expect(hasPendingServerEnqueue("ses-b")).toBe(false);
    expect(fetchMock.mock.calls.filter(([u, i]) => String(u).includes("/api/sandbox/queue/ses-b") && i?.method === "DELETE")).toHaveLength(0);
  });

  it("aborts in-flight cold-boot /prompt on intentional release and never resurrects a zombie sandbox", async () => {
    let capturedSignal: AbortSignal | undefined;
    const promptDeferred = deferred<Response>();
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("/prompt")) {
        capturedSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener("abort", () => {
          promptDeferred.reject(new DOMException("Aborted", "AbortError"));
        });
        return promptDeferred.promise;
      }
      return Promise.resolve(
        new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockResolvedValue(readyInfo("ses-busy", "oc_busy"));
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(coldInfo("ses-busy")),
      open: vi.fn().mockResolvedValue(coldInfo("ses-busy")),
      continue: continueFn,
    };

    const { cancelBackgroundPromptDispatch } = await import("./background-launches");
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({ limit: 2, activeCount: 0, hosts: [] }));
    renderApp({ sessionId: "ses-busy", api, fetchOverview });
    await screen.findByTestId("cold-composer-input");

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "sleep 30" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));

    await waitFor(() => {
      expect(continueFn).toHaveBeenCalledTimes(1);
      expect(capturedSignal).toBeDefined();
    });

    // User clicks "中断并释放" while /prompt is still open -> cancels prompt dispatch before release hits backend.
    act(() => {
      cancelBackgroundPromptDispatch("ses-busy");
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(capturedSignal?.aborted).toBe(true);
    // Must NOT call runtimeApi.continue a second time to resurrect the released sandbox!
    expect(continueFn).toHaveBeenCalledTimes(1);
  });
});

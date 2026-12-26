import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
import { clearAllBackgroundLaunches, hasQueuedBackgroundLaunch } from "./background-launches";
import { HostOverviewProvider } from "./host-overview";

const CONFIG: AgentRuntimeConfig = {
  agentRuntime: "opencode",
  opencodeGatewayBaseUrl: "/api/opencode",
  opencodeAppBaseUrl: "/opencode-app",
  activePin: "2.4.3",
  source: "build",
  warning: null,
};

function overview(aState: "running" | "idle", bState: "running" | "idle"): HostOverview {
  const now = "2026-12-24T09:30:00.000Z";
  return {
    limit: 2,
    activeCount: 2,
    hosts: [
      { productSessionId: "ses-a", workspaceId: "ws-1", state: aState, lastActiveAt: now, readyAt: now, holdsSlot: true },
      { productSessionId: "ses-b", workspaceId: "ws-1", state: bState, lastActiveAt: now, readyAt: now, holdsSlot: true },
    ],
  };
}

function coldInfo(): AgentRuntimeInfo {
  return {
    productSessionId: "ses-c",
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

function readyInfo(): AgentRuntimeInfo {
  return {
    productSessionId: "ses-c",
    opencodeSessionId: "oc_ses-c",
    runtimePin: "2.4.3",
    gatewayBaseUrl: "/api/opencode",
    state: "ready",
    progress: null,
    error: null,
    billing: null,
    host: { state: "idle", lastActiveAt: "2026-12-24T09:30:05.000Z" },
  };
}

function quotaRefusal() {
  return new AgentRuntimeError("quota_exceeded", "Sandbox quota exceeded", 429, "/runtime", {
    quota: {
      limit: 2,
      active: [
        { productSessionId: "ses-a", name: "会话 A", state: "running", lastActiveAt: "2026-12-24T09:28:00.000Z" },
        { productSessionId: "ses-b", name: "会话 B", state: "running", lastActiveAt: "2026-12-24T09:29:00.000Z" },
      ],
    },
  });
}

describe("quota auto-resume", () => {
  afterEach(() => {
    cleanup();
    clearAllBackgroundLaunches();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.cookie = `${LOCALE_COOKIE}=zh; path=/`;
  });

  function mount(
    fetchOverview: () => Promise<HostOverview>,
    api: AgentRuntimeApi,
    callbacks?: {
      onSelectSession?: (sessionId: string) => void;
      onOpenElsewhere?: (workspaceId: string, productSessionId: string) => void;
    },
  ) {
    render(
      <MemoryRouter>
        <LocaleProvider>
          <HostOverviewProvider fetchOverview={fetchOverview}>
            <AgentRuntimeProvider config={CONFIG} runtimeApi={api} appLoader={vi.fn()}>
              <AgentRuntimeView
                workspaceId="ws-1"
                sessionId="ses-c"
                onSelectSession={callbacks?.onSelectSession}
                onOpenElsewhere={callbacks?.onOpenElsewhere}
              />
            </AgentRuntimeProvider>
          </HostOverviewProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );
  }

  it("auto-starts when a busy host becomes idle without clicking Wait", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
      ),
    );

    let aState: "running" | "idle" = "running";
    const fetchOverview = vi.fn(async () => overview(aState, "running"));
    const continueFn = vi
      .fn<AgentRuntimeApi["continue"]>()
      .mockRejectedValueOnce(quotaRefusal())
      .mockResolvedValueOnce(readyInfo());
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo()),
      open: vi.fn().mockResolvedValue(coldInfo()),
      continue: continueFn,
    };

    mount(fetchOverview, api);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // User sends a message from the cold view while A and B are both busy.
    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "帮我继续分析" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // Stays inside the normal conversation view with the submitted prompt visible,
    // puts the quota note in the subtle bottom footer (holders collapsed until toggled),
    // and marks session C as queued for the sidebar indicator.
    expect(screen.queryByTestId("agent-runtime-card")).toBeNull();
    expect(screen.getByTestId("cold-history")).toHaveAttribute("data-host-state", "queued");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("帮我继续分析");
    expect(screen.getByTestId("cold-queued-status")).toHaveTextContent("已进入排队");
    expect(screen.getByTestId("quota-footer")).toBeInTheDocument();
    expect(screen.getByTestId("quota-auto-waiting")).toBeInTheDocument();
    expect(hasQueuedBackgroundLaunch("ses-c")).toBe(true);
    expect(screen.queryByTestId("quota-holder-ses-a")).toBeNull();

    fireEvent.click(screen.getByTestId("quota-toggle-holders"));
    expect(screen.getByTestId("quota-holder-ses-a")).toBeInTheDocument();
    expect(screen.getByTestId("quota-holder-ses-b")).toBeInTheDocument();
    expect(continueFn).toHaveBeenCalledTimes(1);

    // Host A finishes its turn and becomes idle (bound). On the next 3s poll,
    // session C auto-continues without any user click and mounts the chat.
    aState = "idle";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });

    expect(continueFn).toHaveBeenCalledTimes(2);
    expect(hasQueuedBackgroundLaunch("ses-c")).toBe(false);
    expect(screen.getByTestId("opencode-chat")).toBeInTheDocument();
  });

  it("lets the user pause auto-waiting and resume it later", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
      ),
    );
    let aState: "running" | "idle" = "running";
    const fetchOverview = vi.fn(async () => overview(aState, "running"));
    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockResolvedValue(readyInfo());
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo()),
      open: vi.fn().mockRejectedValue(quotaRefusal()),
      continue: continueFn,
    };

    mount(fetchOverview, api);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(screen.getByTestId("quota-auto-waiting")).toBeInTheDocument();
    expect(hasQueuedBackgroundLaunch("ses-c")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "取消排队" }));
    expect(screen.queryByTestId("quota-auto-waiting")).toBeNull();
    expect(hasQueuedBackgroundLaunch("ses-c")).toBe(false);

    // Even after A becomes idle, paused waiting does not call continue.
    aState = "idle";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500);
    });
    expect(continueFn).not.toHaveBeenCalled();

    // Clicking "排队等待空位" resumes watching and picks up the free slot on refresh.
    fireEvent.click(screen.getByRole("button", { name: "排队等待空位" }));
    expect(hasQueuedBackgroundLaunch("ses-c")).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(continueFn).toHaveBeenCalledTimes(1);
  });

  it("routes clicks on a cross-workspace quota holder to onOpenElsewhere instead of onSelectSession", async () => {
    vi.useFakeTimers();
    const now = "2026-12-24T09:30:00.000Z";
    const crossOverview: HostOverview = {
      limit: 2,
      activeCount: 2,
      hosts: [
        { productSessionId: "ses-a", workspaceId: "ws-other", state: "running", lastActiveAt: now, readyAt: now, holdsSlot: true },
        { productSessionId: "ses-b", workspaceId: "ws-1", state: "running", lastActiveAt: now, readyAt: now, holdsSlot: true },
      ],
    };
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo()),
      open: vi.fn().mockRejectedValue(quotaRefusal()),
      continue: vi.fn().mockRejectedValue(quotaRefusal()),
    };
    const onSelectSession = vi.fn();
    const onOpenElsewhere = vi.fn();

    mount(vi.fn(async () => crossOverview), api, { onSelectSession, onOpenElsewhere });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    fireEvent.click(screen.getByTestId("quota-toggle-holders"));
    const foreignRow = screen.getByTestId("quota-holder-ses-a");
    fireEvent.click(foreignRow.querySelector("button.quota-footer-name")!);

    expect(onOpenElsewhere).toHaveBeenCalledWith("ws-other", "ses-a");
    expect(onSelectSession).not.toHaveBeenCalled();

    const localRow = screen.getByTestId("quota-holder-ses-b");
    fireEvent.click(localRow.querySelector("button.quota-footer-name")!);
    expect(onSelectSession).toHaveBeenCalledWith("ses-b");
  });

  it("queues cleanly on 503 sandbox_capacity without showing failed card and resumes once platform capacity frees", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
      ),
    );

    let platformActive = 4;
    const now = "2026-12-24T09:30:00.000Z";
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => ({
      limit: 3,
      activeCount: 1,
      hosts: [{ productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: now, readyAt: now, holdsSlot: true }],
      platform: { limit: 4, activeCount: platformActive },
    }));
    const capacityRefusal = new AgentRuntimeError("quota_exceeded", "No sandbox capacity is available right now. Try again shortly.", 503, "/runtime", {
      quota: { scope: "platform", limit: 4, activeCount: 4, active: [] },
    });
    const continueFn = vi
      .fn<AgentRuntimeApi["continue"]>()
      .mockRejectedValueOnce(capacityRefusal)
      .mockResolvedValueOnce(readyInfo());
    const api: AgentRuntimeApi = {
      get: vi.fn().mockResolvedValue(readyInfo()),
      open: vi.fn().mockResolvedValue(coldInfo()),
      continue: continueFn,
    };

    mount(fetchOverview, api);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    fireEvent.change(screen.getByTestId("cold-composer-input"), { target: { value: "跨用户并发测试" } });
    fireEvent.click(screen.getByTestId("cold-send-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(screen.queryByTestId("agent-runtime-card")).toBeNull();
    expect(screen.queryByText("Agent 运行环境启动失败")).toBeNull();
    expect(screen.getByTestId("cold-history")).toHaveAttribute("data-host-state", "queued");
    expect(screen.getByTestId("quota-auto-waiting")).toHaveTextContent("当前平台并发主机已达上限（4/4），已自动排队");
    expect(hasQueuedBackgroundLaunch("ses-c")).toBe(true);
    expect(continueFn).toHaveBeenCalledTimes(1);

    // While platform stays at 4/4, 3s overview poll must NOT re-call continue (no retry flicker).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(continueFn).toHaveBeenCalledTimes(1);

    // Another user's sandbox releases -> platform drops to 3/4 -> auto-promotes on next poll.
    platformActive = 3;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(continueFn).toHaveBeenCalledTimes(2);
    expect(hasQueuedBackgroundLaunch("ses-c")).toBe(false);
    expect(screen.getByTestId("opencode-chat")).toBeInTheDocument();
  });

  it("renders server-backed overview.queue states (queued, platform ahead, dispatching) and attaches without double prompt", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const now = "2026-12-24T09:30:00.000Z";
    let mode: "user_queued" | "platform_queued" | "dispatching" | "promoted" = "user_queued";
    let sessionReady = false;
    const fetchOverview = vi.fn(async (): Promise<HostOverview> => {
      const baseHosts: HostOverview["hosts"] = [
        { productSessionId: "ses-a", workspaceId: "ws-1", state: "running", lastActiveAt: now, readyAt: now, holdsSlot: true },
        { productSessionId: "ses-b", workspaceId: "ws-1", state: "running", lastActiveAt: now, readyAt: now, holdsSlot: true },
      ];
      if (mode === "promoted") {
        return {
          limit: 2,
          activeCount: 2,
          hosts: [
            baseHosts[0],
            { productSessionId: "ses-c", workspaceId: "ws-1", state: "running", lastActiveAt: now, readyAt: now, holdsSlot: true },
          ],
          queue: [],
        };
      }
      return {
        limit: 2,
        activeCount: 2,
        hosts: baseHosts,
        platform: mode === "platform_queued" ? { limit: 4, activeCount: 4, idleCount: 0 } : undefined,
        queue: [
          {
            productSessionId: "ses-c",
            workspaceId: "ws-1",
            status: mode === "dispatching" ? "dispatching" : "queued",
            reason: mode === "platform_queued" ? "platform_capacity" : "user_quota",
            prompt: "服务端排队测试",
            userPosition: 1,
            userTotal: 2,
            aheadCount: mode === "platform_queued" ? 2 : 0,
            createdAt: now,
          },
        ],
      };
    });

    const continueFn = vi.fn<AgentRuntimeApi["continue"]>().mockResolvedValue(readyInfo());
    const attaching = Promise.withResolvers<AgentRuntimeInfo>();
    const getFn = vi.fn<AgentRuntimeApi["get"]>(async () => (sessionReady ? attaching.promise : coldInfo()));
    const api: AgentRuntimeApi = {
      get: getFn,
      open: vi.fn().mockResolvedValue(coldInfo()),
      continue: continueFn,
    };

    mount(fetchOverview, api);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(screen.getByTestId("cold-history")).toHaveAttribute("data-host-state", "queued");
    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("服务端排队测试");
    expect(screen.getByTestId("quota-auto-waiting")).toHaveTextContent("第 1/2 位");
    expect(continueFn).not.toHaveBeenCalled();

    // Platform capacity queue shows global aheadCount.
    mode = "platform_queued";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(screen.getByTestId("quota-auto-waiting")).toHaveTextContent("前方还有 2 个任务");

    // Backend marks row dispatching -> starting view, must NOT mount OpencodeChat yet.
    mode = "dispatching";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(screen.getByTestId("cold-history")).toHaveAttribute("data-host-state", "starting");
    expect(screen.getByTestId("cold-starting-status")).toBeInTheDocument();
    expect(screen.queryByTestId("opencode-chat")).toBeNull();

    // Backend finishes boot + dispatch -> moves ses-c into hosts and clears queue.
    mode = "promoted";
    sessionReady = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });

    expect(screen.getByTestId("cold-queued-prompt")).toHaveTextContent("服务端排队测试");
    expect(screen.queryByText("取消排队")).toBeNull();
    expect(screen.queryByTestId("cold-composer-input")).toBeNull();
    await act(async () => {
      attaching.resolve(readyInfo());
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByTestId("opencode-chat")).toBeInTheDocument();
    expect(continueFn).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/prompt"))).toBe(false);
  });
});

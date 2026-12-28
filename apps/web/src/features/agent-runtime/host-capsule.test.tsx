import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntimeConfig } from "@/api/runtime-config";
import type { AgentRuntimeApi } from "@/api/opencode-runtime";
import { ApiError } from "@/api/http";
import type { HostOverview } from "@/api/sandbox-hosts";
import { LocaleProvider } from "@/i18n/locale-provider";
import { AgentRuntimeProvider } from "./agent-runtime-provider";
import { AgentRuntimeView } from "./agent-runtime-view";
import { HostCapsule, HostDot } from "./host-capsule";
import { HostOverviewProvider } from "./host-overview";
import { useHostOverview } from "./host-overview-context";
import * as launches from "./background-launches";

const OVERVIEW: HostOverview = {
  limit: 2,
  activeCount: 2,
  hosts: [
    { productSessionId: "ses-run", workspaceId: "ws-1", state: "running", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: true },
    { productSessionId: "ses-idle", workspaceId: "ws-1", state: "idle", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: true },
    { productSessionId: "ses-zz", workspaceId: "ws-2", state: "sleeping", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: false, name: "Old study" },
  ],
};

describe("HostCapsule", () => {
  it("does not let a sleeping record hide the current host in the rail", async () => {
    const fetchOverview = async () => ({
      ...OVERVIEW, hosts: [...OVERVIEW.hosts, { ...OVERVIEW.hosts[2], productSessionId: "ses-idle" }],
    });
    const view = renderHook(() => useHostOverview(), {
      wrapper: ({ children }) => (
        <HostOverviewProvider fetchOverview={fetchOverview} poll={false}>{children}</HostOverviewProvider>
      ),
    });
    await waitFor(() => expect(view.result.current.stateOf("ses-idle")).toBe("idle"));
  });

  it("shows remote quota holders without local actions", async () => {
    const remoteHosts = [{ ...OVERVIEW.hosts[0], environment: "prod", name: "Remote task" }];
    render(
      <LocaleProvider>
        <HostOverviewProvider fetchOverview={async () => ({ limit: 2, activeCount: 1, hosts: [], remoteHosts })} poll={false}>
          <HostCapsule sessionNames={new Map()} currentSessionId={null} onOpenSession={vi.fn()} />
        </HostOverviewProvider>
      </LocaleProvider>,
    );
    fireEvent.click(await screen.findByTestId("host-capsule"));
    expect(screen.getByText(/prod/)).toBeInTheDocument();
    expect(screen.queryByTestId("host-release-ses-run")).toBeNull();
  });
  afterEach(() => cleanup());

  it("ignores old capacity responses and delayed prompt callbacks after the provider unmounts", async () => {
    let resolve!: (overview: HostOverview) => void;
    const pending = new Promise<HostOverview>((done) => { resolve = done; });
    const fetchOverview = vi.fn(() => pending);
    const advance = vi.spyOn(launches, "advanceQueuedLaunches");
    try {
      const view = renderHook(() => useHostOverview().refresh, {
        wrapper: ({ children }) => (
          <HostOverviewProvider fetchOverview={fetchOverview} poll={false}>
            {children}
          </HostOverviewProvider>
        ),
      });
      const refresh = view.result.current;
      expect(fetchOverview).toHaveBeenCalledTimes(1);
      view.unmount();
      resolve({ limit: 2, activeCount: 0, hosts: [] });
      await pending;
      await refresh();
      expect(advance).not.toHaveBeenCalled();
      expect(fetchOverview).toHaveBeenCalledTimes(1);
    } finally {
      advance.mockRestore();
    }
  });

  it("shows active slots in use, hides sleeping hosts, and releases a host", async () => {
    const fetchOverview = vi.fn().mockResolvedValue(OVERVIEW);
    const sleepImpl = vi.fn().mockResolvedValue(undefined);
    const releaseImpl = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    render(
      <LocaleProvider>
      <HostOverviewProvider fetchOverview={fetchOverview} sleepImpl={sleepImpl} releaseImpl={releaseImpl} poll={false}>
        <HostCapsule
          sessionNames={new Map([["ses-run", "Running study"], ["ses-idle", "Idle study"]])}
          currentSessionId="ses-run"
          onOpenSession={onOpenSession}
        />
      </HostOverviewProvider>
      </LocaleProvider>,
    );

    expect(await screen.findByTestId("host-capsule-count")).toHaveTextContent("2/2");
    fireEvent.click(screen.getByTestId("host-capsule"));

    expect(screen.getByTestId("host-row-ses-run")).toHaveAttribute("data-host-state", "running");
    expect(screen.getByTestId("host-row-ses-idle")).toHaveTextContent("Idle study");
    expect(screen.queryByTestId("host-row-ses-zz")).toBeNull();
    expect(screen.queryByTestId("host-sleep-ses-idle")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId("host-release-ses-idle"));
    });
    expect(releaseImpl).toHaveBeenCalledWith("ses-idle");
    await waitFor(() => expect(fetchOverview).toHaveBeenCalledTimes(3));
  });

  it("hides itself when the control plane has no broker", async () => {
    const { ApiError } = await import("@/api/http");
    const fetchOverview = vi.fn().mockRejectedValue(new ApiError(404, "Not Found"));
    render(
      <LocaleProvider>
      <HostOverviewProvider fetchOverview={fetchOverview} poll={false}>
        <HostCapsule sessionNames={new Map()} currentSessionId={null} onOpenSession={vi.fn()} />
      </HostOverviewProvider>
      </LocaleProvider>,
    );
    await waitFor(() => expect(fetchOverview).toHaveBeenCalled());
    expect(screen.queryByTestId("host-capsule")).toBeNull();
  });

  it("renders a dedicated queueing icon for the queued state and nothing for sleeping", () => {
    render(
      <LocaleProvider>
        <HostDot state="queued" />
        <HostDot state="sleeping" />
      </LocaleProvider>,
    );
    const dots = screen.getAllByTestId("host-dot");
    expect(dots).toHaveLength(1);
    expect(dots[0]).toHaveAttribute("data-host-state", "queued");
    expect(dots[0]).toHaveAttribute("aria-label", "排队中");
    expect(dots[0].querySelector("svg")).not.toBeNull();
  });

  it("triggers an immediate runtime re-check and unmounts ready chat when the active host is released", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
      ),
    );
    let alive = true;
    const api: AgentRuntimeApi = {
      get: vi.fn(async () => ({
        productSessionId: "ses-run",
        opencodeSessionId: alive ? "oc_run" : null,
        runtimePin: "2.4.3",
        gatewayBaseUrl: "/api/opencode",
        state: alive ? "ready" : "cold",
        progress: null,
        error: null,
        billing: null,
      })),
      open: vi.fn(async () => ({
        productSessionId: "ses-run",
        opencodeSessionId: "oc_run",
        runtimePin: "2.4.3",
        gatewayBaseUrl: "/api/opencode",
        state: "ready",
        progress: null,
        error: null,
        billing: null,
      })),
      continue: vi.fn(),
    };
    const config: AgentRuntimeConfig = {
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/opencode",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: "2.4.3",
      source: "build",
      warning: null,
    };
    const releaseImpl = vi.fn(async () => {
      alive = false;
    });
    const fetchOverview = vi.fn().mockResolvedValue(OVERVIEW);

    render(
      <MemoryRouter>
        <LocaleProvider>
          <HostOverviewProvider fetchOverview={fetchOverview} releaseImpl={releaseImpl} poll={false}>
            <AgentRuntimeProvider config={config} runtimeApi={api} appLoader={vi.fn()}>
              <HostCapsule
                sessionNames={new Map([["ses-run", "Running study"], ["ses-idle", "Idle study"]])}
                currentSessionId="ses-run"
                onOpenSession={vi.fn()}
              />
              <AgentRuntimeView workspaceId="ws-1" sessionId="ses-run" />
            </AgentRuntimeProvider>
          </HostOverviewProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("opencode-chat")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("host-capsule"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("host-release-ses-run"));
    });

    expect(releaseImpl).toHaveBeenCalledWith("ses-run");
    expect(await screen.findByTestId("cold-history")).toBeInTheDocument();
    expect(screen.queryByTestId("opencode-chat")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("unmounts OpencodeChat immediately while releaseImpl is still pending", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let alive = true;
    let resolveRelease!: () => void;
    const releasePending = new Promise<void>((resolve) => {
      resolveRelease = () => {
        alive = false;
        resolve();
      };
    });
    const releaseImpl = vi.fn(() => releasePending);
    const api: AgentRuntimeApi = {
      get: vi.fn(async () => ({
        productSessionId: "ses-run",
        opencodeSessionId: alive ? "oc_run" : null,
        runtimePin: "2.4.3",
        gatewayBaseUrl: "/api/opencode",
        state: alive ? "ready" : "cold",
        progress: null,
        error: null,
        billing: null,
      })),
      open: vi.fn(async () => ({
        productSessionId: "ses-run",
        opencodeSessionId: "oc_run",
        runtimePin: "2.4.3",
        gatewayBaseUrl: "/api/opencode",
        state: "ready",
        progress: null,
        error: null,
        billing: null,
      })),
      continue: vi.fn(),
    };
    const config: AgentRuntimeConfig = {
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/opencode",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: "2.4.3",
      source: "build",
      warning: null,
    };
    const fetchOverview = vi.fn().mockResolvedValue(OVERVIEW);

    render(
      <MemoryRouter>
        <LocaleProvider>
          <HostOverviewProvider fetchOverview={fetchOverview} releaseImpl={releaseImpl} poll={false}>
            <AgentRuntimeProvider config={config} runtimeApi={api} appLoader={vi.fn()}>
              <HostCapsule
                sessionNames={new Map([["ses-run", "Running study"], ["ses-idle", "Idle study"]])}
                currentSessionId="ses-run"
                onOpenSession={vi.fn()}
              />
              <AgentRuntimeView workspaceId="ws-1" sessionId="ses-run" />
            </AgentRuntimeProvider>
          </HostOverviewProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("opencode-chat")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("host-capsule"));
    fireEvent.click(screen.getByTestId("host-release-ses-run"));

    // OpencodeChat must unmount synchronously / immediately before releaseImpl resolves.
    await waitFor(() => expect(screen.queryByTestId("opencode-chat")).toBeNull());
    expect(releaseImpl).toHaveBeenCalledWith("ses-run");

    await act(async () => {
      resolveRelease();
    });
    expect(await screen.findByTestId("cold-history")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("stays unmounted with zero Gateway fetches while post-release api.get check is delayed", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let alive = true;
    const delayedGet = new Promise<void>((resolve) => setTimeout(resolve, 60));
    const releaseImpl = vi.fn(async () => {
      alive = false;
    });
    const api: AgentRuntimeApi = {
      get: vi.fn(async () => {
        await delayedGet;
        return {
          productSessionId: "ses-run",
          opencodeSessionId: alive ? "oc_run" : null,
          runtimePin: "2.4.3",
          gatewayBaseUrl: "/api/opencode",
          state: alive ? "ready" : "cold",
          progress: null,
          error: null,
          billing: null,
        };
      }),
      open: vi.fn(async () => ({
        productSessionId: "ses-run",
        opencodeSessionId: "oc_run",
        runtimePin: "2.4.3",
        gatewayBaseUrl: "/api/opencode",
        state: "ready",
        progress: null,
        error: null,
        billing: null,
      })),
      continue: vi.fn(),
    };
    const config: AgentRuntimeConfig = {
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/opencode",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: "2.4.3",
      source: "build",
      warning: null,
    };
    const fetchOverview = vi.fn().mockResolvedValue(OVERVIEW);

    render(
      <MemoryRouter>
        <LocaleProvider>
          <HostOverviewProvider fetchOverview={fetchOverview} releaseImpl={releaseImpl} poll={false}>
            <AgentRuntimeProvider config={config} runtimeApi={api} appLoader={vi.fn()}>
              <HostCapsule
                sessionNames={new Map([["ses-run", "Running study"], ["ses-idle", "Idle study"]])}
                currentSessionId="ses-run"
                onOpenSession={vi.fn()}
              />
              <AgentRuntimeView workspaceId="ws-1" sessionId="ses-run" />
            </AgentRuntimeProvider>
          </HostOverviewProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("opencode-chat")).toBeInTheDocument();
    const callsBeforeRelease = fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/opencode/")).length;
    expect(callsBeforeRelease).toBeGreaterThan(0);
    fetchMock.mockClear();

    fireEvent.click(screen.getByTestId("host-capsule"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("host-release-ses-run"));
      await Promise.resolve();
    });

    // Even before delayedGet resolves, ColdHistoryView takes over immediately and OpencodeChat never re-mounts.
    expect(await screen.findByTestId("cold-history")).toBeInTheDocument();
    expect(screen.queryByTestId("opencode-chat")).toBeNull();

    await act(async () => {
      await delayedGet;
      await Promise.resolve();
    });
    expect(screen.queryByTestId("opencode-chat")).toBeNull();
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/opencode/"))).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it.each(["closed", "reconnecting"] as const)("recovers the host list after a server restart (%s stream)", async (state) => {
    class OverviewStream extends EventTarget {
      static instances: OverviewStream[] = [];
      static CLOSED = 2;
      readyState = 1;
      onopen?: () => void;
      onerror?: () => void;
      close = vi.fn();
      constructor() {
        super();
        OverviewStream.instances.push(this);
      }
    }
    vi.stubGlobal("EventSource", OverviewStream);
    vi.useFakeTimers();
    try {
      const old = Promise.withResolvers<HostOverview>();
      const fetchOverview = vi.fn()
        .mockResolvedValueOnce({ ...OVERVIEW, version: 42 })
        .mockReturnValueOnce(old.promise)
        .mockResolvedValue({ hosts: [], activeCount: 0, limit: 2, version: 0 });
      const view = renderHook(() => useHostOverview(), {
        wrapper: ({ children }) => (
          <HostOverviewProvider fetchOverview={fetchOverview}>{children}</HostOverviewProvider>
        ),
      });
      const source = OverviewStream.instances[0];
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(view.result.current.stateOf("ses-run")).toBe("running");
      const stale = view.result.current.refresh();
      await act(async () => {
        source.readyState = state === "closed" ? OverviewStream.CLOSED : 0;
        source.onerror?.();
        if (state === "closed") old.reject(new ApiError(404, "old process"));
        else old.resolve({ ...OVERVIEW, version: 43 });
        await stale;
      });
      expect(view.result.current.supported).toBe(true);
      expect(view.result.current.stateOf("ses-run")).toBe("none");
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
      expect(OverviewStream.instances).toHaveLength(state === "closed" ? 2 : 1);
      const current = OverviewStream.instances.at(-1)!;
      act(() => {
        current.onopen?.();
        current.dispatchEvent(new MessageEvent("overview", { data: JSON.stringify({ ...OVERVIEW, version: 1 }) }));
      });
      expect(view.result.current.stateOf("ses-run")).toBe("running");
      act(() => {
        current.readyState = OverviewStream.CLOSED;
        current.onerror?.();
        view.unmount();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
      expect(OverviewStream.instances.at(-1)).toBe(current);
      expect(current.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("syncs cross-tab release via SSE overview push, ignores stale versions, and unmounts OpencodeChat immediately", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    class MockEventSource {
      static instances: MockEventSource[] = [];
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      listeners = new Map<string, Set<(ev: MessageEvent) => void>>();
      closed = false;
      constructor(public url: string, public init?: EventSourceInit) {
        MockEventSource.instances.push(this);
      }
      addEventListener(type: string, fn: EventListener) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn as (ev: MessageEvent) => void);
      }
      removeEventListener(type: string, fn: EventListener) {
        this.listeners.get(type)?.delete(fn as (ev: MessageEvent) => void);
      }
      emit(type: string, payload: unknown) {
        const event = { data: JSON.stringify(payload) } as MessageEvent;
        for (const fn of this.listeners.get(type) ?? []) fn(event);
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal("EventSource", MockEventSource);

    let alive = true;
    const api: AgentRuntimeApi = {
      get: vi.fn(async () => ({
        productSessionId: "ses-run",
        opencodeSessionId: alive ? "oc_run" : null,
        runtimePin: "2.4.3",
        gatewayBaseUrl: "/api/opencode",
        state: alive ? "ready" : "cold",
        progress: null,
        error: null,
        billing: null,
      })),
      open: vi.fn(async () => ({
        productSessionId: "ses-run",
        opencodeSessionId: "oc_run",
        runtimePin: "2.4.3",
        gatewayBaseUrl: "/api/opencode",
        state: "ready",
        progress: null,
        error: null,
        billing: null,
      })),
      continue: vi.fn(),
    };
    const config: AgentRuntimeConfig = {
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/opencode",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: "2.4.3",
      source: "build",
      warning: null,
    };
    const fetchOverview = vi.fn().mockResolvedValue({ ...OVERVIEW, version: 5 });

    render(
      <MemoryRouter>
        <LocaleProvider>
          <HostOverviewProvider fetchOverview={fetchOverview} poll={true}>
            <AgentRuntimeProvider config={config} runtimeApi={api} appLoader={vi.fn()}>
              <HostCapsule
                sessionNames={new Map([["ses-run", "Running study"], ["ses-idle", "Idle study"]])}
                currentSessionId="ses-run"
                onOpenSession={vi.fn()}
              />
              <AgentRuntimeView workspaceId="ws-1" sessionId="ses-run" />
            </AgentRuntimeProvider>
          </HostOverviewProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("opencode-chat")).toBeInTheDocument();
    expect(await screen.findByTestId("host-capsule-count")).toHaveTextContent("2/2");
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].url).toBe("/api/sandbox/events");

    // Stale lower-version SSE frame is ignored.
    await act(async () => {
      MockEventSource.instances[0].emit("overview", { limit: 2, activeCount: 0, hosts: [], version: 2 });
    });
    expect(screen.getByTestId("host-capsule-count")).toHaveTextContent("2/2");

    // A restarted control plane starts its counter over. Accept its first
    // snapshot instead of pinning the old host list until page reload.
    await act(async () => {
      MockEventSource.instances[0].onopen?.();
      MockEventSource.instances[0].emit("overview", {
        ...OVERVIEW, hosts: OVERVIEW.hosts.filter(h => h.productSessionId === "ses-run"), activeCount: 1, version: 1,
      });
    });
    expect(screen.getByTestId("host-capsule-count")).toHaveTextContent("1/2");

    // Newer SSE frame moves ses-run to transitional `releasing` (holdsSlot: false).
    alive = false;
    await act(async () => {
      MockEventSource.instances[0].emit("overview", {
        limit: 2,
        activeCount: 1,
        version: 6,
        hosts: [
          { productSessionId: "ses-run", workspaceId: "ws-1", state: "releasing", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: false },
          { productSessionId: "ses-idle", workspaceId: "ws-1", state: "idle", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: true },
        ],
      });
    });

    expect(await screen.findByTestId("cold-history")).toBeInTheDocument();
    expect(screen.queryByTestId("opencode-chat")).toBeNull();
    expect(screen.getByTestId("host-capsule-count")).toHaveTextContent("1/2");
    vi.unstubAllGlobals();
  });
});

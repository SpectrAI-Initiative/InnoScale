import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { AgentRuntimeConfig } from "@/api/runtime-config";
import type { AgentBillingInfo } from "@/api/opencode-runtime";
import {
  AgentRuntimeError,
  type AgentRuntimeApi,
  type AgentRuntimeInfo,
} from "@/api/opencode-runtime";
import { LOCALE_COOKIE } from "@/i18n";
import { useLocaleSwitch } from "@/i18n/locale-context";
import { LocaleProvider } from "@/i18n/locale-provider";
import { AgentRuntimeProvider } from "./agent-runtime-provider";
import { AgentRuntimeView } from "./agent-runtime-view";
import { GATEWAY_FAILURE_THRESHOLD } from "./runtime-reducer";
import type { LoadedOpenCodeApp, OpenCodeAppLoader } from "./opencode/load-opencode-app";
import { OpenCodeAppError } from "./opencode/manifest";
import type { OpenCodeAppModule, OpenCodeAppProps } from "./opencode/types";

const theme = vi.hoisted(() => ({ resolved: undefined as "light" | "dark" | undefined }));
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: theme.resolved }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  theme.resolved = undefined;
  // The locale lives in a cookie, which outlives a test.
  document.cookie = `${LOCALE_COOKIE}=zh; path=/`;
});

const OPENCODE: AgentRuntimeConfig = {
  agentRuntime: "opencode",
  opencodeGatewayBaseUrl: "/api/opencode",
  opencodeAppBaseUrl: "/opencode-app",
  activePin: "v2.4.2",
  source: "build",
  warning: null,
};

function ready(patch: Partial<AgentRuntimeInfo> = {}): AgentRuntimeInfo {
  return {
    productSessionId: "ses-1",
    opencodeSessionId: "oc_ses-1",
    runtimePin: "v2.4.2",
    gatewayBaseUrl: "/api/opencode",
    state: "ready",
    progress: null,
    error: null,
    billing: null,
    ...patch,
  };
}

function runtimeApi(overrides: Partial<AgentRuntimeApi> = {}): AgentRuntimeApi {
  return {
    get: vi.fn().mockResolvedValue(ready()),
    open: vi.fn().mockResolvedValue(ready()),
    continue: vi.fn().mockResolvedValue(ready()),
    ...overrides,
  };
}

/** An App build that writes what it was given into the slot and reports its disposal. */
function mockApp(pinId: string, onDispose?: () => void) {
  return {
    pinId,
    mount: vi.fn<OpenCodeAppModule["mount"]>((slot, props) => {
      const node = document.createElement("div");
      node.textContent = `app ${pinId} on ${props.server.type} ${props.server.url} for ${props.sessionId}`;
      slot.appendChild(node);
      return () => {
        node.remove();
        onDispose?.();
      };
    }),
  };
}

function loaderFor(app: OpenCodeAppModule): OpenCodeAppLoader {
  const loaded: LoadedOpenCodeApp = { format: "module", pinId: app.pinId, version: null, app };
  return vi.fn().mockResolvedValue(loaded);
}

/** The page build of the same pin, as the manifest of the iframe format names it. */
const PAGE_SRC =
  "/opencode-app/v2.4.2/index.html?session={sessionId}&productSession={productSessionId}&server={server}&theme={theme}&locale={locale}";
/** The Gateway path, as the App receives it: absolute (upstream needs it, see server-connection.ts). */
const GATEWAY_ABSOLUTE = new URL("/api/opencode", document.baseURI).href;
const pageLoader: OpenCodeAppLoader = vi.fn().mockResolvedValue({ format: "iframe", pinId: "v2.4.2", version: null, src: PAGE_SRC });

function renderView(options: {
  config?: AgentRuntimeConfig;
  api?: AgentRuntimeApi;
  loader?: OpenCodeAppLoader;
  sessionId?: string;
  onSelectSession?: (sessionId: string) => void;
  onSessionGone?: (sessionId: string) => void;
  /** Where the router starts; `/` by default. */
  path?: string;
  useNativeChat?: boolean;
  children?: ReactNode;
} = {}) {
  const api = options.api ?? runtimeApi();
  const utils = render(
    <MemoryRouter initialEntries={[options.path ?? "/"]}>
      <LocaleProvider>
        <AgentRuntimeProvider
          config={options.config ?? OPENCODE}
          runtimeApi={api}
          appLoader={options.loader ?? loaderFor(mockApp("v2.4.2"))}
        >
          {options.children}
          <AgentRuntimeView
            workspaceId="ws-1"
            sessionId={options.sessionId ?? "ses-1"}
            onSelectSession={options.onSelectSession}
            onSessionGone={options.onSessionGone}
            useNativeChat={options.useNativeChat ?? false}
          />
        </AgentRuntimeProvider>
      </LocaleProvider>
    </MemoryRouter>,
  );
  return { ...utils, api };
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

const refusal = (code: ConstructorParameters<typeof AgentRuntimeError>[0]) =>
  new AgentRuntimeError(code, `control plane said ${code}`);

/** What the Gateway answers the App's own requests. */
const gatewayResponse = (status: number, body: unknown = { error: "x" }) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
      ),
    ),
  );

/** Waits for the wrapped fetch, its signal to the watch, and whatever the shell does with it. */
const throughGateway = (url = "/api/opencode/global/health") =>
  act(async () => {
    await fetch(url).catch(() => undefined);
  });

describe("AgentRuntimeView in opencode mode", () => {
  it("mounts the official App of the runtime pin in #opencode-slot", async () => {
    const app = mockApp("v2.4.2");
    renderView({ loader: loaderFor(app) });

    const slot = await screen.findByTestId("opencode-slot");
    await waitFor(() => expect(app.mount).toHaveBeenCalledTimes(1));
    const [slotElement, props] = app.mount.mock.calls[0] as [HTMLElement, OpenCodeAppProps];
    expect(slotElement).toBe(slot);
    expect(props).toEqual({
      server: { type: "http", url: GATEWAY_ABSOLUTE },
      sessionId: "oc_ses-1",
      productSessionId: "ses-1",
      theme: "light",
      locale: "zh",
    });
    expect(slot).toHaveTextContent(`app v2.4.2 on http ${GATEWAY_ABSOLUTE} for oc_ses-1`);
    expect(slot).toHaveAttribute("data-runtime-pin", "v2.4.2");
    expect(slot).toHaveAttribute("data-app-pin", "v2.4.2");
    expect(screen.getByTestId("agent-runtime-bar")).toHaveTextContent("OpenCode · pin v2.4.2");
    expect(screen.getByTestId("agent-runtime-state")).toHaveTextContent("主机运行中");
  });

  it("hands the App the shell's dark mode and language, and updates them without remounting", async () => {
    const updates: OpenCodeAppProps[] = [];
    const handle = Object.assign(() => {}, { update: (next: OpenCodeAppProps) => updates.push(next) });
    const app = { pinId: "v2.4.2", mount: vi.fn(() => handle) };
    renderView({
      loader: loaderFor(app),
      children: <SwitchLocaleButton />,
    });
    await waitFor(() => expect(app.mount).toHaveBeenCalledTimes(1));
    theme.resolved = "dark";

    fireEvent.click(screen.getByRole("button", { name: "switch locale" }));

    await waitFor(() => expect(updates.at(-1)).toMatchObject({ theme: "dark", locale: "en" }));
    expect(app.mount).toHaveBeenCalledTimes(1);
  });

  it("hands the App the Gateway the control plane named for this session, as an absolute URL", async () => {
    const app = mockApp("v2.4.2");
    renderView({ loader: loaderFor(app), api: runtimeApi({ open: vi.fn().mockResolvedValue(ready({ gatewayBaseUrl: "/api/opencode-eu" })) }) });

    await waitFor(() => expect(app.mount).toHaveBeenCalledTimes(1));
    const [, props] = app.mount.mock.calls[0] as [HTMLElement, OpenCodeAppProps];
    expect(props.server.url).toBe(new URL("/api/opencode-eu", document.baseURI).href);
  });

  it("loads the page build in a same-origin iframe with both sessions, the gateway, theme and language", async () => {
    renderView({ loader: pageLoader });
    const slot = await screen.findByTestId("opencode-slot");
    await waitFor(() => expect(slot).toHaveAttribute("data-app-format", "iframe"));
    const iframe = slot.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute("src")).toBe(
      `/opencode-app/v2.4.2/index.html?session=oc_ses-1&productSession=ses-1&server=${encodeURIComponent(GATEWAY_ABSOLUTE)}&theme=light&locale=zh`,
    );
    expect(iframe!.getAttribute("sandbox")).toContain("allow-scripts");
  });

  it("refuses a page build whose reported pin is not the runtime's", async () => {
    renderView({ loader: pageLoader });
    const slot = await screen.findByTestId("opencode-slot");
    // The slot exists before the build is loaded; the page inside it only after.
    await waitFor(() => expect(slot.querySelector("iframe")).not.toBeNull());
    const iframe = slot.querySelector("iframe")!;

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: { source: "opencode-app", type: "hello", pinId: "v2.3.0" },
        }),
      );
    });

    expect(await screen.findByText("官方界面与运行时版本不一致")).toBeInTheDocument();
    // The card names the pin the page said it is, not the one its manifest announced.
    expect(screen.getByText(/运行时 pin 是 v2\.4\.2，加载到的界面 pin 是 v2\.3\.0/)).toBeInTheDocument();
    expect(screen.getByTestId("agent-runtime-bar")).toHaveAttribute("data-app-pin", "v2.3.0");
    expect(document.getElementById("opencode-slot")).toBeNull();
  });

  it("ignores App messages that did not come from the App page", async () => {
    renderView({ loader: pageLoader });
    const slot = await screen.findByTestId("opencode-slot");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { source: "opencode-app", type: "hello", pinId: "v2.3.0" } }));
    });
    expect(slot).toBeInTheDocument();
    expect(screen.queryByText("官方界面与运行时版本不一致")).toBeNull();
  });

  it("does not start a sandbox for a cold session until the user asks", async () => {
    const pending = deferred<AgentRuntimeInfo>();
    const api = runtimeApi({
      open: vi.fn().mockResolvedValue(ready({ state: "cold", opencodeSessionId: null })),
      continue: vi.fn().mockReturnValue(pending.promise),
    });
    const app = mockApp("v2.4.2");
    renderView({ api, loader: loaderFor(app) });

    expect(await screen.findByText("这个会话当前没有运行中的沙箱")).toBeInTheDocument();
    expect(api.continue).not.toHaveBeenCalled();
    expect(document.getElementById("opencode-slot")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "启动沙箱并继续对话" }));
    expect(await screen.findByText("正在创建对话，请稍候")).toBeInTheDocument();
    expect(api.continue).toHaveBeenCalledWith("ws-1", "ses-1", expect.any(Object));

    await act(async () => pending.resolve(ready()));
    expect(await screen.findByTestId("opencode-slot")).toHaveTextContent("app v2.4.2");
  });

  it("hides sandbox implementation details while a conversation is being created", async () => {
    const pending = deferred<AgentRuntimeInfo>();
    const open = vi.fn((_workspaceId: string, _sessionId: string, options: { onProgress?: (info: AgentRuntimeInfo) => void }) => {
      options.onProgress?.(ready({ state: "starting", opencodeSessionId: null, progress: "creating sandbox" }));
      return pending.promise;
    });
    renderView({ api: runtimeApi({ open }) });

    expect(await screen.findByText("正在创建对话，请稍候")).toBeInTheDocument();
    expect(screen.queryByText("creating sandbox")).not.toBeInTheDocument();
    expect(screen.queryByText(/已等待/)).not.toBeInTheDocument();

    await act(async () => pending.resolve(ready()));
    await screen.findByTestId("opencode-slot");
  });

  it.each([
    ["forbidden", "无权访问这个会话的运行环境"],
    ["not_found", "控制面的 Agent 运行时接口尚未就绪"],
    ["timeout", "等待沙箱就绪超时"],
    ["failed", "Agent 运行环境启动失败"],
  ] as const)("shows copy for a %s refusal and offers a retry", async (code, title) => {
    const api = runtimeApi({ open: vi.fn().mockRejectedValue(refusal(code)) });
    renderView({ api });

    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(document.getElementById("opencode-slot")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(api.open).toHaveBeenCalledTimes(2));
  });

  it("U57: retrying from QuotaCard calls continue directly and transitions straight to ready without stopping in cold", async () => {
    const api = runtimeApi({
      open: vi.fn().mockRejectedValue(refusal("quota_exceeded")),
      continue: vi.fn().mockResolvedValue(ready()),
    });
    renderView({ api });

    expect(await screen.findByText("已达到并发上限")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(api.continue).toHaveBeenCalledWith("ws-1", "ses-1", expect.any(Object)));
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("opencode-slot")).toHaveTextContent("app v2.4.2");
    expect(screen.queryByText("这个会话当前没有运行中的沙箱")).toBeNull();
  });

  it("Bug 1 Option A: QuotaCard can stop a busy session inline and immediately retry", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ released: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const quotaErr = new AgentRuntimeError("quota_exceeded", "limit reached", 429, "", {
      quota: {
        limit: 2,
        active: [{ productSessionId: "ses-busy-1", name: "推理中任务A" }],
      },
    });
    const api = runtimeApi({
      open: vi.fn().mockRejectedValue(quotaErr),
      continue: vi.fn().mockResolvedValue(ready()),
    });
    renderView({ api });

    const stopBtn = await screen.findByTestId("quota-release-ses-busy-1");
    expect(stopBtn).toHaveTextContent("停止并继续");
    fireEvent.click(stopBtn);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sandbox/sessions/ses-busy-1/release",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ force: true }),
        }),
      ),
    );
    await waitFor(() => expect(api.continue).toHaveBeenCalledWith("ws-1", "ses-1", expect.any(Object)));
    expect(await screen.findByTestId("opencode-slot")).toHaveTextContent("app v2.4.2");
  });

  it("U38: tells the shell once when the control plane refuses the session (deleted elsewhere)", async () => {
    const onSessionGone = vi.fn();
    const api = runtimeApi({ open: vi.fn().mockRejectedValue(refusal("forbidden")) });
    renderView({ api, onSessionGone });

    expect(await screen.findByText("无权访问这个会话的运行环境")).toBeInTheDocument();
    expect(screen.getByText(/可能已在别处被删除/)).toBeInTheDocument();
    await waitFor(() => expect(onSessionGone).toHaveBeenCalledWith("ses-1"));
    // Fired once per refusal, not on every render.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSessionGone).toHaveBeenCalledTimes(1);
  });

  it("sends a Billing refusal to the settings view without reloading, and offers to try again", async () => {
    const api = runtimeApi({
      open: vi.fn().mockRejectedValue(refusal("billing_rejected")),
      continue: vi.fn().mockRejectedValue(refusal("billing_rejected")),
    });
    renderView({ api });
    expect(await screen.findByText("无法启动 Agent 会话：算力余额不足或当前套餐不可用")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "前往设置" })).toHaveAttribute("href", "/workspace/ws-1?view=settings");
    // With no Billing details the retry is simply another attempt to continue the session.
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(api.continue).toHaveBeenCalledWith("ws-1", "ses-1", expect.any(Object)));
    expect(await screen.findByText("无法启动 Agent 会话：算力余额不足或当前套餐不可用")).toBeInTheDocument();
  });

  it("names the pin whose App build is missing", async () => {
    const loader = vi.fn().mockRejectedValue(
      new OpenCodeAppError("not_found", "App manifest /opencode-app/v2.4.2/manifest.json returned 404"),
    );
    renderView({ loader });

    expect(await screen.findByText("官方 OpenCode 界面的构建物尚未发布")).toBeInTheDocument();
    expect(screen.getByText(/运行时 pin 是 v2.4.2/)).toBeInTheDocument();
    expect(document.getElementById("opencode-slot")).toBeNull();
  });

  it("refuses an App that is not the runtime's pin", async () => {
    renderView({ loader: loaderFor(mockApp("v2.3.0")) });

    expect(await screen.findByText("官方界面与运行时版本不一致")).toBeInTheDocument();
    expect(document.getElementById("opencode-slot")).toBeNull();
  });

  it("recovers when mounting fails once", async () => {
    // The boundary logs the failure; keep it out of the test output.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const mount = vi.fn<OpenCodeAppModule["mount"]>()
      .mockImplementationOnce(() => { throw new Error("Solid root not found"); })
      .mockImplementationOnce((slot: HTMLElement) => {
        const node = document.createElement("div");
        node.textContent = "app mounted on retry";
        slot.appendChild(node);
        return () => node.remove();
      });
    renderView({ loader: loaderFor({ pinId: "v2.4.2", mount }) });

    expect(await screen.findByText("官方 OpenCode 界面加载失败")).toBeInTheDocument();
    expect(screen.getByText(/Solid root not found/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("app mounted on retry")).toBeInTheDocument();
    expect(mount).toHaveBeenCalledTimes(2);
    expect(consoleError).toHaveBeenCalledWith("OpenCode App mount failed", expect.any(Error), expect.anything());
    consoleError.mockRestore();
  });

  it("leaves no Gateway watch behind when a mount fails, so the retry does not count every request twice", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const plain = vi.fn<() => Promise<Response>>(() => Promise.reject(new TypeError("Failed to fetch")));
    vi.stubGlobal("fetch", plain);
    const mount = vi.fn<OpenCodeAppModule["mount"]>()
      .mockImplementationOnce(() => { throw new Error("Solid root not found"); })
      .mockImplementationOnce((slot: HTMLElement) => {
        const node = document.createElement("div");
        slot.appendChild(node);
        return () => node.remove();
      });
    const view = renderView({ loader: loaderFor({ pinId: "v2.4.2", mount }) });
    expect(await screen.findByText("官方 OpenCode 界面加载失败")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByTestId("opencode-slot");

    // Two unanswered requests stay below the threshold; a watch stacked on a leftover one would count four.
    for (let attempt = 0; attempt < GATEWAY_FAILURE_THRESHOLD - 1; attempt++) await throughGateway("/api/opencode/global/event");
    await waitFor(() => expect(plain).toHaveBeenCalledTimes(GATEWAY_FAILURE_THRESHOLD - 1));
    expect(screen.queryByTestId("agent-gateway-lost")).toBeNull();

    // And the page gets its own fetch back, not the one a leftover watch wrapped.
    view.unmount();
    expect(window.fetch).toBe(plain);
    consoleError.mockRestore();
  });

  it("disposes the App when the session changes and mounts for the new one", async () => {
    const onFirstDisposed = vi.fn();
    const first = mockApp("v2.4.2", onFirstDisposed);
    const second = mockApp("v2.4.2");
    const loader = vi.fn().mockResolvedValueOnce({ format: "module", pinId: "v2.4.2", version: null, app: first })
      .mockResolvedValue({ format: "module", pinId: "v2.4.2", version: null, app: second });
    const api = runtimeApi();
    const view = renderView({ api, loader, sessionId: "ses-1" });
    await waitFor(() => expect(first.mount).toHaveBeenCalledTimes(1));

    view.rerender(
      <MemoryRouter>
        <LocaleProvider>
          <AgentRuntimeProvider config={OPENCODE} runtimeApi={api} appLoader={loader}>
            <AgentRuntimeView workspaceId="ws-1" sessionId="ses-2" useNativeChat={false} />
          </AgentRuntimeProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(second.mount).toHaveBeenCalledTimes(1));
    expect(onFirstDisposed).toHaveBeenCalledTimes(1);
    expect(api.open).toHaveBeenLastCalledWith("ws-1", "ses-2", expect.any(Object));
  });

  it("disposes the App on unmount", async () => {
    const onDispose = vi.fn();
    const view = renderView({ loader: loaderFor(mockApp("v2.4.2", onDispose)) });
    await waitFor(() => expect(view.container.querySelector("#opencode-slot")).toHaveTextContent("app v2.4.2"));

    view.unmount();

    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(document.getElementById("opencode-slot")).toBeNull();
  });
});

/** Uses the shell's own language switch, as the header does. */
function SwitchLocaleButton() {
  const setLocale = useLocaleSwitch().setLocale;
  return (
    <button type="button" onClick={() => setLocale("en")}>
      switch locale
    </button>
  );
}

describe("AgentRuntimeView while the App is mounted", () => {
  const SINCE = new Date(Date.now() - (2 * 24 * 60 + 7 * 60 + 5) * 60_000).toISOString();
  const SUSPENDED: AgentBillingInfo = {
    status: "suspended",
    reason: "overdue",
    balance: "-12.40",
    currency: "CNY",
    since: SINCE,
    retainedUntil: "2026-12-28T10:00:00.000Z",
    rechargeUrl: "/billing",
  };
  const arrears = () =>
    new AgentRuntimeError("billing_rejected", "Billing suspended the account", 402, "/runtime", { billing: SUSPENDED });

  /** Mounts the App; its traffic is then driven by the test through the gateway fetch stub. */
  async function mountApp(api: AgentRuntimeApi = runtimeApi(), path?: string) {
    const app = mockApp("v2.4.2");
    const view = renderView({ api, loader: loaderFor(app), path });
    await waitFor(() => expect(app.mount).toHaveBeenCalledTimes(1));
    return { ...view, app, api };
  }

  it("cuts the conversation off with Billing's facts when the account is suspended mid-chat", async () => {
    const api = runtimeApi({ get: vi.fn().mockRejectedValue(arrears()) });
    // The Gateway must be stubbed before the App mounts: the watch wraps the fetch it finds then.
    gatewayResponse(402, { error: "suspended", code: "billing_rejected" });
    await mountApp(api);
    // The App's own request meets the suspension; the shell asks the control plane right away.
    await throughGateway();

    const card = await screen.findByTestId("agent-runtime-card");
    expect(card).toHaveTextContent("算力账户已欠费，Agent 会话已暂停");
    expect(card).toHaveTextContent("已欠费 2 天 7 小时");
    expect(card).toHaveTextContent("CNY -12.40");
    expect(card).toHaveTextContent("对话进行中账户被停用");
    expect(card).toHaveTextContent("2026年12月28日");
    expect(screen.getByRole("link", { name: "前往充值" })).toHaveAttribute("href", "/billing");
    expect(document.getElementById("opencode-slot")).toBeNull();
    expect(screen.getByTestId("agent-runtime-billing")).toHaveTextContent("账户欠费");
    expect(api.get).toHaveBeenCalledWith("ws-1", "ses-1", expect.anything());
  });

  it("says an administrator suspended the billing account, without arrears or a top-up link", async () => {
    const suspendedByAdmin: AgentBillingInfo = {
      status: "suspended",
      reason: "account_suspended",
      balance: null,
      currency: null,
      since: "2026-12-11T02:00:00.000Z",
      retainedUntil: null,
      rechargeUrl: "/workspace/ws-1?view=settings",
    };
    const api = runtimeApi({
      get: vi.fn().mockRejectedValue(
        new AgentRuntimeError("billing_rejected", "计费账户已停用", 402, "/runtime", { billing: suspendedByAdmin }),
      ),
    });
    gatewayResponse(402, { error: "suspended", code: "billing_rejected" });
    await mountApp(api);
    await throughGateway();

    const card = await screen.findByTestId("agent-runtime-card");
    expect(card).toHaveTextContent("计费账户已停用，无法启动 Agent 会话");
    expect(card).toHaveTextContent("管理员停用了你的计费账户");
    expect(card).toHaveTextContent("停用时间");
    expect(card).not.toHaveTextContent("已欠费");
    expect(screen.queryByRole("link", { name: "前往充值" })).toBeNull();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.getByTestId("agent-runtime-billing")).toHaveTextContent("计费已停用");
    expect(document.getElementById("opencode-slot")).toBeNull();
  });

  it("starts the sandbox again when the user settled Billing", async () => {
    const api = runtimeApi({ get: vi.fn().mockRejectedValue(arrears()), continue: vi.fn().mockResolvedValue(ready()) });
    gatewayResponse(402);
    await mountApp(api);
    await throughGateway();
    await screen.findByTestId("agent-runtime-card");

    fireEvent.click(screen.getByRole("button", { name: "已处理，继续对话" }));

    await waitFor(() => expect(api.continue).toHaveBeenCalledWith("ws-1", "ses-1", expect.any(Object)));
    expect(await screen.findByTestId("opencode-slot")).toHaveTextContent("app v2.4.2");
    expect(screen.queryByTestId("agent-runtime-billing")).toBeNull();
  });

  it("falls back to the plain Billing copy when Billing sent no details", async () => {
    const api = runtimeApi({ get: vi.fn().mockRejectedValue(refusal("billing_rejected")) });
    gatewayResponse(402);
    await mountApp(api);
    await throughGateway("/api/opencode/session/oc_ses-1/message");

    const card = await screen.findByTestId("agent-runtime-card");
    expect(card).toHaveTextContent("无法启动 Agent 会话：算力余额不足或当前套餐不可用");
    expect(screen.queryByTestId("agent-runtime-lead")).toBeNull();
  });

  it("shows a sandbox recycled mid-conversation as such, then restores it", async () => {
    const api = runtimeApi({
      get: vi.fn().mockResolvedValue(ready({ state: "cold", opencodeSessionId: null })),
      continue: vi.fn().mockResolvedValue(ready()),
    });
    await mountApp(api);
    // A recycled sandbox fails no App request; a periodic check is what notices it.
    await act(async () => { window.dispatchEvent(new Event("online")); });

    expect(await screen.findByText(/对话进行中沙箱被回收了/)).toBeInTheDocument();
    expect(document.getElementById("opencode-slot")).toBeNull();
    expect(screen.getByTestId("agent-runtime-state")).toHaveTextContent("主机已回收");

    fireEvent.click(screen.getByRole("button", { name: "恢复云主机并继续对话" }));
    expect(await screen.findByTestId("opencode-slot")).toHaveTextContent("app v2.4.2");
  });

  it("U34: re-checks the runtime on visibilitychange (sleep/background resume) and switches to cold if recycled", async () => {
    const api = runtimeApi({
      get: vi.fn().mockResolvedValue(ready({ state: "cold", opencodeSessionId: null })),
    });
    await mountApp(api);

    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    try {
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(await screen.findByText(/对话进行中沙箱被回收了/)).toBeInTheDocument();
      expect(api.get).toHaveBeenCalledWith("ws-1", "ses-1", expect.anything());
    } finally {
      if (visibilityDescriptor) Object.defineProperty(document, "visibilityState", visibilityDescriptor);
      else delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  it("keeps the App mounted while the control plane cannot be reached, and says so after a few tries", async () => {
    const api = runtimeApi({ get: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) });
    const { app } = await mountApp(api);
    const check = () => act(async () => { window.dispatchEvent(new Event("online")); });

    await check();
    expect(screen.queryByTestId("agent-connection-banner")).toBeNull();
    await check();
    await check();

    expect(await screen.findByTestId("agent-connection-banner")).toHaveTextContent("暂时联系不上控制面");
    expect(app.mount).toHaveBeenCalledTimes(1);
    expect(document.getElementById("opencode-slot")).not.toBeNull();

    vi.mocked(api.get).mockResolvedValue(ready());
    await check();
    await waitFor(() => expect(screen.queryByTestId("agent-connection-banner")).toBeNull());
  });

  it("covers the App with its own notice when the Gateway stops answering, until it answers again", async () => {
    const gateway = vi.fn<() => Promise<Response>>(() => Promise.reject(new TypeError("Failed to fetch")));
    vi.stubGlobal("fetch", gateway);
    const { api } = await mountApp();

    await throughGateway("/api/opencode/global/event");
    await throughGateway("/api/opencode/global/event");
    expect(screen.queryByTestId("agent-gateway-lost")).toBeNull();
    await throughGateway("/api/opencode/global/event");

    expect(await screen.findByTestId("agent-gateway-lost")).toHaveTextContent("与 Agent 网关的连接中断");
    expect(screen.getByTestId("opencode-slot")).toHaveTextContent("app v2.4.2");
    // A connection problem is not a decision by the control plane: it was not asked.
    expect(api.get).not.toHaveBeenCalled();

    // The App's next request is answered: the Gateway is back, and the notice goes away by itself.
    gateway.mockImplementation(() => Promise.resolve(new Response("{}")));
    await throughGateway("/api/opencode/global/health");
    await waitFor(() => expect(screen.queryByTestId("agent-gateway-lost")).toBeNull());
    expect(api.get).not.toHaveBeenCalled();
    expect(screen.getByTestId("opencode-slot")).toHaveTextContent("app v2.4.2");
  });

  it("asks control plane with verify=1 on Gateway 502 and transitions out of fake-ready to cold", async () => {
    const api = runtimeApi({
      get: vi.fn().mockResolvedValue(ready({ state: "cold", opencodeSessionId: null })),
    });
    gatewayResponse(502, { error: "Agent runtime is unavailable" });
    await mountApp(api);
    await throughGateway("/api/opencode/session/oc_ses-1/prompt");

    expect(await screen.findByText(/对话进行中沙箱被回收了/)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("ws-1", "ses-1", expect.objectContaining({ verify: true }));
    expect(document.getElementById("opencode-slot")).toBeNull();
  });

  it("asks the control plane when the user tries the Gateway again by hand", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    const { api } = await mountApp();
    for (let attempt = 0; attempt < GATEWAY_FAILURE_THRESHOLD; attempt++) await throughGateway("/api/opencode/global/event");
    expect(await screen.findByTestId("agent-gateway-lost")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "再试一次" }));
    await waitFor(() => expect(screen.queryByTestId("agent-gateway-lost")).toBeNull());
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it("watches only the Gateway's requests and restores fetch when the App goes away", async () => {
    const plain = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", plain);
    const { unmount } = await mountApp();
    const watched = window.fetch;
    expect(watched).not.toBe(plain);

    await act(async () => { await fetch("/api/settings"); });
    expect(screen.queryByTestId("agent-gateway-lost")).toBeNull();
    expect(screen.queryByTestId("agent-connection-banner")).toBeNull();

    unmount();
    expect(window.fetch).toBe(plain);
  });

  it("shows an offline banner until the network is back, then checks the runtime at once", async () => {
    const { api } = await mountApp();

    act(() => { window.dispatchEvent(new Event("offline")); });
    expect(screen.getByTestId("agent-connection-banner")).toHaveTextContent("网络已断开");
    expect(api.get).not.toHaveBeenCalled();

    act(() => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(screen.queryByTestId("agent-connection-banner")).toBeNull());
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it("keeps following the network when no App is mounted, so the banner cannot get stuck", async () => {
    const { api } = await mountApp();
    act(() => { window.dispatchEvent(new Event("offline")); });
    expect(screen.getByTestId("agent-connection-banner")).toHaveTextContent("网络已断开");

    // The control plane then suspends the account: the App goes away while the page is still offline.
    vi.mocked(api.get).mockRejectedValue(arrears());
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByTestId("agent-runtime-card")).toHaveTextContent("算力账户已欠费");
    expect(screen.getByTestId("agent-connection-banner")).toHaveTextContent("网络已断开");

    // The network returns while no App is mounted; nothing else will ever say so again.
    act(() => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(screen.queryByTestId("agent-connection-banner")).toBeNull());
  });

  it("checks the runtime when the window gets the focus back", async () => {
    const { api } = await mountApp();
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
  });

  it("says the network is down from the first moment on a page opened offline", async () => {
    const own = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    try {
      await mountApp();
      expect(screen.getByTestId("agent-connection-banner")).toHaveTextContent("网络已断开");

      act(() => { window.dispatchEvent(new Event("online")); });
      await waitFor(() => expect(screen.queryByTestId("agent-connection-banner")).toBeNull());
    } finally {
      if (own) Object.defineProperty(navigator, "onLine", own);
      else Reflect.deleteProperty(navigator, "onLine");
    }
  });

  it("sends an ended session back to the login entry, to return to this session", async () => {
    // jsdom cannot navigate; record where the shell was about to send the browser instead.
    const replace = vi.fn();
    vi.stubGlobal("location", { ...window.location, replace });
    const api = runtimeApi({ get: vi.fn().mockRejectedValue(new AgentRuntimeError("unauthorized", "Unauthorized", 401)) });
    await mountApp(api, "/workspace/ws-1?view=agent&session=ses-1");

    await act(async () => { window.dispatchEvent(new Event("online")); });

    expect(await screen.findByText("登录已过期，正在前往登录…")).toBeInTheDocument();
    expect(document.getElementById("opencode-slot")).toBeNull();
    expect(replace).toHaveBeenCalledWith("/login?next=%2Fworkspace%2Fws-1%3Fview%3Dagent%26session%3Dses-1");
  });

  it("follows a runtime that is upgraded to another pin under a mounted App", async () => {
    const api = runtimeApi({ get: vi.fn().mockResolvedValue(ready({ runtimePin: "v2.5.0", opencodeSessionId: "oc_ses-2" })) });
    const next = mockApp("v2.5.0");
    const loader = vi.fn().mockResolvedValueOnce({ format: "module", pinId: "v2.4.2", version: null, app: mockApp("v2.4.2") })
      .mockResolvedValue({ format: "module", pinId: "v2.5.0", version: null, app: next });
    renderView({ api, loader });
    await screen.findByTestId("opencode-slot");

    await act(async () => { window.dispatchEvent(new Event("online")); });

    const slot = await screen.findByTestId("opencode-slot");
    await waitFor(() => expect(slot).toHaveTextContent(`app v2.5.0 on http ${GATEWAY_ABSOLUTE} for oc_ses-2`));
    expect(slot).toHaveAttribute("data-app-pin", "v2.5.0");
    expect(loader).toHaveBeenCalledWith("v2.5.0");
  });

  it("lists the sessions that hold the sandboxes on a quota refusal and switches to one", async () => {
    const onSelectSession = vi.fn();
    const api = runtimeApi({
      open: vi.fn().mockRejectedValue(
        new AgentRuntimeError("quota_exceeded", "Sandbox quota exceeded", 429, "/runtime", {
          quota: {
            limit: 2,
            active: [{ productSessionId: "ses-a", name: "Agent 1" }, { productSessionId: "ses-b", name: "Agent 2" }],
          },
        }),
      ),
    });
    renderView({ api, onSelectSession });

    const card = await screen.findByTestId("agent-runtime-card");
    expect(card).toHaveTextContent("正在推理的会话（上限 2 个）");
    fireEvent.click(screen.getByRole("button", { name: "切换到 Agent 2" }));
    expect(onSelectSession).toHaveBeenCalledWith("ses-b");
  });
});

describe("AgentRuntimeView in default native OpencodeChat mode", () => {
  it("mounts OpencodeChat by default when runtime is ready", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/event")) {
          return Promise.resolve(new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } }));
        }
        return Promise.resolve(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }));
      }),
    );

    const api = runtimeApi();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <LocaleProvider>
          <AgentRuntimeProvider config={OPENCODE} runtimeApi={api} appLoader={loaderFor(mockApp("v2.4.2"))}>
            <AgentRuntimeView workspaceId="ws-1" sessionId="ses-1" />
          </AgentRuntimeProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    const chat = await screen.findByTestId("opencode-chat");
    expect(chat).toHaveAttribute("data-session-id", "oc_ses-1");
    expect(document.getElementById("opencode-slot")).toBeNull();
  });

  it("does not invoke appLoader in default native OpencodeChat mode even if probe manifest would 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/event")) {
          return Promise.resolve(new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } }));
        }
        return Promise.resolve(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }));
      }),
    );

    const api = runtimeApi();
    const failingLoader = vi.fn().mockRejectedValue(new Error("GET /opencode-app/2.4.3/manifest.json 404"));
    render(
      <MemoryRouter initialEntries={["/"]}>
        <LocaleProvider>
          <AgentRuntimeProvider config={OPENCODE} runtimeApi={api} appLoader={failingLoader}>
            <AgentRuntimeView workspaceId="ws-1" sessionId="ses-1" />
          </AgentRuntimeProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    const chat = await screen.findByTestId("opencode-chat");
    expect(chat).toHaveAttribute("data-session-id", "oc_ses-1");
    expect(failingLoader).not.toHaveBeenCalled();
  });

  it("keeps empty cold sessions cold without calling continue until user clicks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ session: { id: "ses-1", name: "Agent 1", createdAt: "" }, messages: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );
    const pending = deferred<AgentRuntimeInfo>();
    const api = runtimeApi({
      open: vi.fn().mockResolvedValue(ready({ state: "cold", opencodeSessionId: null })),
      continue: vi.fn().mockReturnValue(pending.promise),
    });

    render(
      <MemoryRouter initialEntries={["/"]}>
        <LocaleProvider>
          <AgentRuntimeProvider config={OPENCODE} runtimeApi={api} appLoader={loaderFor(mockApp("v2.4.2"))}>
            <AgentRuntimeView workspaceId="ws-1" sessionId="ses-1" />
          </AgentRuntimeProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("这个会话当前没有运行中的沙箱")).toBeInTheDocument();
    expect(api.continue).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "启动沙箱并继续对话" }));
    expect(api.continue).toHaveBeenCalledWith("ws-1", "ses-1", expect.any(Object));
  });

  it("U15: echoes COS history in cold state without calling continue until requested", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/agent-sessions/ses-1")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: { id: "ses-1", name: "Agent 1", createdAt: "" },
                opencode: {
                  messages: [
                    { id: "u1", role: "user", time: 1000, parts: [{ type: "text", text: "冷回显问题 BETA-20" }] },
                    { id: "a1", role: "assistant", time: 2000, finish: "stop", parts: [{ type: "text", text: "云端历史回答已保留" }] },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }));
      }),
    );
    const api = runtimeApi({
      open: vi.fn().mockResolvedValue(ready({ state: "cold", opencodeSessionId: null })),
      continue: vi.fn().mockResolvedValue(ready()),
    });

    render(
      <MemoryRouter initialEntries={["/"]}>
        <LocaleProvider>
          <AgentRuntimeProvider config={OPENCODE} runtimeApi={api} appLoader={loaderFor(mockApp("v2.4.2"))}>
            <AgentRuntimeView workspaceId="ws-1" sessionId="ses-1" />
          </AgentRuntimeProvider>
        </LocaleProvider>
      </MemoryRouter>,
    );

    const echo = await screen.findByTestId("cold-history-echo");
    expect(echo).toHaveTextContent("冷回显问题 BETA-20");
    expect(echo).toHaveTextContent("云端历史回答已保留");
    expect(screen.getByTestId("cold-continue-banner")).toHaveTextContent("这个会话当前没有运行中的沙箱");
    expect(api.continue).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("cold-continue-btn"));
    await waitFor(() => expect(api.continue).toHaveBeenCalledTimes(1));
  });

  it("U54: shows a dismissible degraded-restore banner only when runtime.info.degraded is true", async () => {
    const degradedApi = runtimeApi({ open: vi.fn().mockResolvedValue(ready({ degraded: true })) });
    const first = renderView({ api: degradedApi });

    const banner = await screen.findByTestId("agent-degraded-banner");
    expect(banner).toHaveTextContent("已从历史恢复对话，部分沙箱临时文件可能已重置，请确认");
    expect(await screen.findByTestId("opencode-slot")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("agent-degraded-dismiss"));
    expect(screen.queryByTestId("agent-degraded-banner")).toBeNull();
    first.unmount();

    const cleanApi = runtimeApi({ open: vi.fn().mockResolvedValue(ready()) });
    renderView({ api: cleanApi });
    expect(await screen.findByTestId("opencode-slot")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-degraded-banner")).toBeNull();
  });

  it.each([
    ["sandbox_capacity", "平台算力容量暂时已满"],
    ["sandbox_circuit_open", "沙箱创建已触发熔断保护"],
    ["sandbox_disabled", "Agent 沙箱功能当前已关闭"],
  ] as const)("U13: shows localized platform refusal copy and data-runtime-code for %s", async (code, title) => {
    const refusedApi = runtimeApi({
      open: vi.fn().mockResolvedValue(ready({ state: "cold", opencodeSessionId: null })),
      continue: vi.fn().mockRejectedValue(new AgentRuntimeError(code, `server ${code}`, 503)),
    });
    renderView({ api: refusedApi });

    fireEvent.click(await screen.findByRole("button", { name: "启动沙箱并继续对话" }));

    expect(await screen.findByText(title)).toBeInTheDocument();
    const root = screen.getByTestId("agent-runtime");
    expect(root.getAttribute("data-agent-status")).toBe("failed");
    expect(root.getAttribute("data-runtime-code")).toBe(code);
  });
});

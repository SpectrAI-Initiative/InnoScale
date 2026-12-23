import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/locale-provider";
import type { AgentSessionDetail } from "@/lib/agent/agent-history-client";
import type { Skill } from "@/types";
import { ColdHistoryView, OpencodeChat } from "./opencode-chat";

const fetchAgentSessionDetailMock = vi.fn<(workspaceId: string, sessionId: string) => Promise<AgentSessionDetail>>();
const updateAgentSessionPreferencesMock = vi.fn<
  (workspaceId: string, sessionId: string, prefs: { model?: string; agentMode?: string; draft?: string }) => Promise<unknown>
>();
const useSkillsMock = vi.fn<() => { skills: Skill[]; isLoading: boolean; error: unknown; mutate: ReturnType<typeof vi.fn> }>(() => ({
  skills: [],
  isLoading: false,
  error: undefined,
  mutate: vi.fn(),
}));

vi.mock("@/lib/agent/agent-history-client", () => ({
  fetchAgentSessionDetail: (workspaceId: string, sessionId: string) =>
    fetchAgentSessionDetailMock(workspaceId, sessionId),
  updateAgentSessionPreferences: (
    workspaceId: string,
    sessionId: string,
    prefs: { model?: string; agentMode?: string; draft?: string },
  ) => updateAgentSessionPreferencesMock(workspaceId, sessionId, prefs),
}));

vi.mock("@/lib/hooks/use-skills", () => ({
  useSkills: () => useSkillsMock(),
}));

function makeMsg(opts: {
  id: string;
  role: "user" | "assistant";
  text: string;
  created: number;
  completed?: number;
  finish?: string;
  extraParts?: Array<Record<string, unknown>>;
}) {
  return {
    info: {
      id: opts.id,
      role: opts.role,
      time: {
        created: opts.created,
        ...(opts.completed !== undefined ? { completed: opts.completed } : {}),
      },
      ...(opts.finish ? { finish: opts.finish } : {}),
    },
    parts: [
      { type: "text", text: opts.text },
      ...(opts.extraParts ?? []),
    ],
  };
}

function emptyDetail(sessionId: string): AgentSessionDetail {
  return {
    id: sessionId,
    name: sessionId,
    createdAt: "2026-12-16T00:00:00.000Z",
    messages: [],
  };
}

function renderWithLocale(ui: React.ReactElement) {
  return render(<LocaleProvider>{ui}</LocaleProvider>);
}

beforeEach(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
  document.cookie = "innoscale_locale=zh";
  fetchAgentSessionDetailMock.mockReset();
  updateAgentSessionPreferencesMock.mockReset();
  updateAgentSessionPreferencesMock.mockResolvedValue({});
  useSkillsMock.mockReturnValue({
    skills: [],
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  });
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ColdHistoryView (U15)", () => {
  it("echoes COS history read-only without calling Gateway and triggers onContinue on click", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    fetchAgentSessionDetailMock.mockResolvedValue({
      id: "prod_cold_1",
      name: "Cold Session",
      createdAt: "2026-12-16T00:00:00.000Z",
      messages: [],
      opencode: {
        version: 1,
        format: "opencode",
        exportedAt: "2026-12-16T00:01:00.000Z",
        messages: [
          makeMsg({ id: "u1", role: "user", text: "ECHO_USER_TOKEN", created: 1000 }),
          makeMsg({
            id: "a1",
            role: "assistant",
            text: "ECHO_ASSISTANT_TOKEN",
            created: 2000,
            completed: 2500,
          }),
        ],
      },
    });
    const onContinue = vi.fn();

    renderWithLocale(
      <ColdHistoryView
        workspaceId="ws_1"
        sessionId="prod_cold_1"
        locale="zh"
        title="工作区未激活"
        body="历史记录已保留"
        actionLabel="启动沙箱并继续对话"
        onContinue={onContinue}
      />,
    );

    const echo = await screen.findByTestId("cold-history-echo");
    expect(echo.getAttribute("data-session-id")).toBe("prod_cold_1");
    expect(screen.getAllByTestId("oc-message").map((el) => el.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("ECHO_USER_TOKEN"),
        expect.stringContaining("ECHO_ASSISTANT_TOKEN"),
      ]),
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("cold-continue-btn"));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it("falls back to RuntimeStatePanel when COS history is empty", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_empty"));
    const onContinue = vi.fn();

    renderWithLocale(
      <ColdHistoryView
        workspaceId="ws_1"
        sessionId="prod_empty"
        locale="zh"
        title="未启动沙箱"
        body="点击下方按钮启动"
        actionLabel="启动沙箱并继续对话"
        onContinue={onContinue}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("未启动沙箱")).toBeTruthy();
    });
    expect(screen.queryByTestId("cold-history-echo")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "启动沙箱并继续对话" }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});

describe("OpencodeChat (U16, U17, U21-U24, U28-U30)", () => {
  it("merges COS seed with shorter live Gateway window chronologically (U16 / U21)", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue({
      id: "prod_merge",
      name: "Merge",
      createdAt: "2026-12-16T00:00:00.000Z",
      messages: [],
      opencode: {
        version: 1,
        format: "opencode",
        exportedAt: "2026-12-16T00:01:00.000Z",
        messages: [
          makeMsg({ id: "u1", role: "user", text: "TURN1_USER", created: 100 }),
          makeMsg({ id: "a1", role: "assistant", text: "TURN1_ASSISTANT", created: 200, completed: 250, finish: "stop" }),
        ],
      },
    });

    const liveWindow = [
      makeMsg({ id: "u2", role: "user", text: "TURN2_USER", created: 300 }),
      makeMsg({ id: "a2", role: "assistant", text: "TURN2_ASSISTANT", created: 400, completed: 450, finish: "stop" }),
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/message")) {
          return new Response(JSON.stringify(liveWindow), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderWithLocale(
      <OpencodeChat
        serverUrl="/api/opencode"
        sessionId="oc_merge"
        productSessionId="prod_merge"
        workspaceId="ws_1"
        locale="zh"
        onGatewaySignal={vi.fn()}
      />,
    );

    await waitFor(() => {
      const rendered = screen.getAllByTestId("oc-message");
      expect(rendered).toHaveLength(4);
      expect(rendered.map((el) => el.getAttribute("data-role"))).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(rendered[0].textContent).toContain("TURN1_USER");
      expect(rendered[1].textContent).toContain("TURN1_ASSISTANT");
      expect(rendered[2].textContent).toContain("TURN2_USER");
      expect(rendered[3].textContent).toContain("TURN2_ASSISTANT");
    });
  });

  it("isolates transcripts across session remounts (U17)", async () => {
    fetchAgentSessionDetailMock.mockImplementation(async (_ws, pid) => emptyDetail(pid));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/session/oc_A/message")) {
          return new Response(
            JSON.stringify([makeMsg({ id: "a_u1", role: "user", text: "SESSION_A_ONLY", created: 100 })]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/session/oc_B/message")) {
          return new Response(
            JSON.stringify([makeMsg({ id: "b_u1", role: "user", text: "SESSION_B_ONLY", created: 200 })]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const { rerender } = renderWithLocale(
      <OpencodeChat
        key="prod_A"
        serverUrl="/api/opencode"
        sessionId="oc_A"
        productSessionId="prod_A"
        workspaceId="ws_1"
        locale="zh"
        onGatewaySignal={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("opencode-chat").textContent).toContain("SESSION_A_ONLY");
    });

    rerender(
      <LocaleProvider>
        <OpencodeChat
          key="prod_B"
          serverUrl="/api/opencode"
          sessionId="oc_B"
          productSessionId="prod_B"
          workspaceId="ws_1"
          locale="zh"
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      const root = screen.getByTestId("opencode-chat");
      expect(root.textContent).toContain("SESSION_B_ONLY");
      expect(root.textContent).not.toContain("SESSION_A_ONLY");
    });
  });

  it("renders tool step state.output fallback and opens artifact preview on click (U22 / U30)", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_art"));
    const onOpenPreview = vi.fn();
    const msg = makeMsg({
      id: "a_art",
      role: "assistant",
      text: "已生成实验报告。",
      created: 200,
      completed: 350,
      finish: "stop",
      extraParts: [
        {
          type: "tool",
          name: "write_report",
          state: {
            status: "completed",
            input: { command: "generate-report" },
            output: "wrote /research/accept-report-30.md",
          },
          time: { created: 210, completed: 310 },
        },
      ],
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/message")) {
          return new Response(JSON.stringify([msg]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderWithLocale(
      <OpencodeChat
        serverUrl="/api/opencode"
        sessionId="oc_art"
        productSessionId="prod_art"
        workspaceId="ws_1"
        locale="zh"
        onGatewaySignal={vi.fn()}
        onOpenPreview={onOpenPreview}
      />,
    );

    const step = await screen.findByTestId("oc-tool-step");
    expect(step.textContent).toContain("accept-report-30.md");
    expect(step.textContent).toContain("wrote /research/accept-report-30.md");

    const card = await screen.findByTestId("oc-artifact-card");
    expect(card.textContent).toContain("accept-report-30.md");
    fireEvent.click(card.querySelector("button.oc-chat-artifact-main")!);
    expect(onOpenPreview).toHaveBeenCalledWith("/research/accept-report-30.md");
  });

  it("interrupts active streaming on stop click and clears steer window (U23)", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_stop"));
    const now = Date.now();
    let hasSentSlow = false;
    let interrupted = false;
    const interruptCalls: string[] = [];
    const promptCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/interrupt")) {
          interrupted = true;
          interruptCalls.push(url);
          return new Response(JSON.stringify({ interrupted: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/prompt")) {
          hasSentSlow = true;
          promptCalls.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ id: `u_${promptCalls.length}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/message")) {
          if (!hasSentSlow) {
            return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
          }
          const payload = interrupted
            ? [
                makeMsg({ id: "u_stop", role: "user", text: "SLOW_TASK", created: now - 100 }),
                makeMsg({
                  id: "a_stop",
                  role: "assistant",
                  text: "PARTIAL_ANSWER",
                  created: now - 50,
                  completed: Date.now(),
                  finish: "stop",
                }),
              ]
            : [
                makeMsg({ id: "u_stop", role: "user", text: "SLOW_TASK", created: now - 100 }),
                makeMsg({ id: "a_stop", role: "assistant", text: "PARTIAL_ANSWER", created: now - 50 }),
              ];
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderWithLocale(
      <OpencodeChat
        serverUrl="/api/opencode"
        sessionId="oc_stop"
        productSessionId="prod_stop"
        workspaceId="ws_1"
        locale="zh"
        onGatewaySignal={vi.fn()}
      />,
    );

    await screen.findByTestId("opencode-chat");
    const textarea = screen.getByTestId("oc-composer-input");
    fireEvent.change(textarea, { target: { value: "SLOW_TASK" } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));

    const stopBtn = await screen.findByTestId("oc-stop-btn");
    expect(screen.getByTestId("opencode-chat").getAttribute("data-streaming")).toBe("true");
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(interruptCalls).toHaveLength(1);
      expect(screen.getByTestId("opencode-chat").getAttribute("data-streaming")).toBe("false");
    });

    // Next send immediately after Stop must go directly without steer confirmation.
    fireEvent.change(screen.getByTestId("oc-composer-input"), { target: { value: "FOLLOW_UP_AFTER_STOP" } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));

    await waitFor(() => {
      expect(promptCalls).toHaveLength(2);
    });
    expect(screen.queryByTestId("oc-steer-confirm")).toBeNull();
    expect(promptCalls[1]).toContain("FOLLOW_UP_AFTER_STOP");
  });

  it("shows steer confirmation during active streaming (cancel + submit) and bypasses when idle (U24)", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_steer"));
    const now = Date.now();
    let settled = false;
    const promptBodies: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/prompt")) {
          promptBodies.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ id: `u_${promptBodies.length}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/message")) {
          const list = settled
            ? [
                makeMsg({ id: "u1", role: "user", text: "BASE_TASK", created: now - 100 }),
                makeMsg({
                  id: "a1",
                  role: "assistant",
                  text: "DONE",
                  created: now - 50,
                  completed: now + 50,
                  finish: "stop",
                }),
              ]
            : [
                makeMsg({ id: "u1", role: "user", text: "BASE_TASK", created: now - 100 }),
                makeMsg({ id: "a1", role: "assistant", text: "WORKING", created: now - 50 }),
              ];
          return new Response(JSON.stringify(list), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const { rerender } = renderWithLocale(
      <OpencodeChat
        key="steer-streaming"
        serverUrl="/api/opencode"
        sessionId="oc_steer"
        productSessionId="prod_steer"
        workspaceId="ws_1"
        locale="zh"
        onGatewaySignal={vi.fn()}
      />,
    );

    await screen.findByTestId("oc-stop-btn");
    const textarea = screen.getByTestId("oc-composer-input");
    fireEvent.change(textarea, { target: { value: "STEER_HINT" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    const confirm = await screen.findByTestId("oc-steer-confirm");
    expect(confirm).toBeTruthy();
    expect(promptBodies).toHaveLength(0);

    fireEvent.click(screen.getByTestId("oc-steer-cancel"));
    expect(screen.queryByTestId("oc-steer-confirm")).toBeNull();
    expect(promptBodies).toHaveLength(0);

    // Re-trigger and confirm steer
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await screen.findByTestId("oc-steer-confirm");
    fireEvent.click(screen.getByTestId("oc-steer-submit"));

    await waitFor(() => {
      expect(promptBodies).toHaveLength(1);
    });
    expect(promptBodies[0]).toContain("STEER_HINT");

    // Idle session must send directly without steer confirmation.
    settled = true;
    rerender(
      <LocaleProvider>
        <OpencodeChat
          key="steer-idle"
          serverUrl="/api/opencode"
          sessionId="oc_steer_idle"
          productSessionId="prod_steer"
          workspaceId="ws_1"
          locale="zh"
          onGatewaySignal={vi.fn()}
        />
      </LocaleProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("opencode-chat").getAttribute("data-streaming")).toBe("false");
    });
    const idleInput = screen.getByTestId("oc-composer-input");
    fireEvent.change(idleInput, { target: { value: "IDLE_DIRECT" } });
    fireEvent.keyDown(idleInput, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(promptBodies).toHaveLength(2);
    });
    expect(screen.queryByTestId("oc-steer-confirm")).toBeNull();
  });

  it("disables send on whitespace input and notifies onFirstPrompt after first prompt (U28 / U29)", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_first"));
    const onFirstPrompt = vi.fn();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/prompt")) {
          return new Response(JSON.stringify({ id: "u_first" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderWithLocale(
      <OpencodeChat
        serverUrl="/api/opencode"
        sessionId="oc_first"
        productSessionId="prod_first"
        workspaceId="ws_1"
        locale="zh"
        onGatewaySignal={vi.fn()}
        onFirstPrompt={onFirstPrompt}
      />,
    );

    await screen.findByTestId("opencode-chat");
    const textarea = screen.getByTestId("oc-composer-input");
    const sendBtn = screen.getByTestId("oc-send-btn") as HTMLButtonElement;

    expect(sendBtn.disabled).toBe(true);
    fireEvent.change(textarea, { target: { value: "   \n  " } });
    expect(sendBtn.disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: "分析小鼠脑切片空间转录组数据" } });
    expect(sendBtn.disabled).toBe(false);
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(onFirstPrompt).toHaveBeenCalledWith("分析小鼠脑切片空间转录组数据");
    });
  });
});

describe("OpencodeChat lifecycle edges (U31, U44)", () => {
  function renderChat(productSessionId: string, sessionId: string) {
    return renderWithLocale(
      <OpencodeChat
        serverUrl="/api/opencode"
        sessionId={sessionId}
        productSessionId={productSessionId}
        workspaceId="ws_1"
        locale="zh"
        onGatewaySignal={vi.fn()}
      />,
    );
  }

  it("U31: after a refresh mid-generation, Stop still interrupts the running answer", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_refresh"));
    const now = Date.now();
    // The page was reloaded while the answer was streaming: no local turn, only
    // the poll's unfinished assistant message. The poll keeps returning it
    // unfinished, as a slow OpenCode would right after the interrupt.
    const inFlight = [
      makeMsg({ id: "u_r", role: "user", text: "SLOW_TASK", created: now - 2000 }),
      makeMsg({ id: "a_r", role: "assistant", text: "PARTIAL", created: now - 1000 }),
    ];
    const interruptCalls: string[] = [];
    const promptBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/interrupt")) {
          interruptCalls.push(url);
          return new Response(JSON.stringify({ interrupted: true }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/prompt")) {
          promptBodies.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ id: "u_next" }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/message")) {
          return new Response(JSON.stringify(inFlight), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_refresh", "oc_refresh");

    const stopBtn = await screen.findByTestId("oc-stop-btn");
    expect(screen.getByTestId("opencode-chat").getAttribute("data-streaming")).toBe("true");
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(interruptCalls).toHaveLength(1);
      expect(screen.getByTestId("opencode-chat").getAttribute("data-streaming")).toBe("false");
    });
    expect(screen.queryByTestId("oc-stop-btn")).toBeNull();

    // The stopped answer no longer counts as running: the next question goes out directly.
    fireEvent.change(screen.getByTestId("oc-composer-input"), { target: { value: "AFTER_REFRESH_STOP" } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(promptBodies).toHaveLength(1));
    expect(screen.queryByTestId("oc-steer-confirm")).toBeNull();
    expect(promptBodies[0]).toContain("AFTER_REFRESH_STOP");
  });

  it("U44: a prompt refused with 401 gives the text back and keeps it across a remount until it is sent", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_draft"));
    let promptStatus = 401;
    const promptBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/prompt")) {
          promptBodies.push(String(init?.body ?? ""));
          return promptStatus === 401
            ? new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } })
            : new Response(JSON.stringify({ id: "u_ok" }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const first = renderChat("prod_draft", "oc_draft");
    await screen.findByTestId("opencode-chat");
    fireEvent.change(screen.getByTestId("oc-composer-input"), { target: { value: "DRAFT-44 未发送的长问题" } });
    expect(sessionStorage.getItem("innoscale:chat-draft:prod_draft")).toBe("DRAFT-44 未发送的长问题");
    fireEvent.click(screen.getByTestId("oc-send-btn"));

    await waitFor(() => expect(promptBodies).toHaveLength(1));
    await waitFor(() => {
      expect((screen.getByTestId("oc-composer-input") as HTMLTextAreaElement).value).toBe("DRAFT-44 未发送的长问题");
    });
    expect(screen.getByTestId("oc-chat-notice")).toBeTruthy();
    expect(sessionStorage.getItem("innoscale:chat-draft:prod_draft")).toBe("DRAFT-44 未发送的长问题");

    // The sign-in round trip reloads the page: the chat mounts again with the draft.
    first.unmount();
    promptStatus = 200;
    renderChat("prod_draft", "oc_draft");
    await screen.findByTestId("opencode-chat");
    expect((screen.getByTestId("oc-composer-input") as HTMLTextAreaElement).value).toBe("DRAFT-44 未发送的长问题");

    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(promptBodies).toHaveLength(2));
    await waitFor(() => expect(sessionStorage.getItem("innoscale:chat-draft:prod_draft")).toBeNull());
    expect((screen.getByTestId("oc-composer-input") as HTMLTextAreaElement).value).toBe("");
  });

  it("U51: drafts belong to their own session", async () => {
    fetchAgentSessionDetailMock.mockImplementation(async (_ws, pid) => emptyDetail(pid));
    sessionStorage.setItem("innoscale:chat-draft:prod_a", "A 的草稿");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/message")) return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const a = renderChat("prod_a", "oc_a");
    await screen.findByTestId("opencode-chat");
    expect((screen.getByTestId("oc-composer-input") as HTMLTextAreaElement).value).toBe("A 的草稿");
    a.unmount();

    renderChat("prod_b", "oc_b");
    await screen.findByTestId("opencode-chat");
    expect((screen.getByTestId("oc-composer-input") as HTMLTextAreaElement).value).toBe("");
    expect(sessionStorage.getItem("innoscale:chat-draft:prod_a")).toBe("A 的草稿");
  });

  it("U35 / U50: network rejection and HTTP 413 restore the prompt text and show a notice", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_err"));
    let mode: "network" | "413" = "network";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/prompt")) {
          if (mode === "network") throw new TypeError("Failed to fetch");
          return new Response(JSON.stringify({ error: "Prompt exceeds maximum size", code: "payload_too_large" }), {
            status: 413,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/message")) return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_err", "oc_err");
    await screen.findByTestId("opencode-chat");
    const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;

    fireEvent.change(box, { target: { value: "OFFLINE-TEXT-35" } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(screen.getByTestId("oc-chat-notice").textContent).toContain("Failed to fetch"));
    expect(box.value).toBe("OFFLINE-TEXT-35");

    mode = "413";
    const bigText = "X".repeat(25_000);
    fireEvent.change(box, { target: { value: bigText } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(screen.getByTestId("oc-chat-notice").textContent).toContain("maximum size"));
    expect(box.value).toBe(bigText);
  });

  it("U48: renders credits from tokens excluding cache reads and floors non-zero usage at 0.1", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_usage"));
    const msgs = [
      makeMsg({ id: "u1", role: "user", text: "Turn 1", created: 100 }),
      {
        ...makeMsg({ id: "a1", role: "assistant", text: "Answer 1", created: 200, completed: 300, finish: "stop" }),
        info: {
          id: "a1",
          role: "assistant",
          time: { created: 200, completed: 300 },
          finish: "stop",
          tokens: { input: 12_000, output: 8_000, reasoning: 0, cache: { read: 5_000 } },
        },
      },
      makeMsg({ id: "u2", role: "user", text: "Turn 2", created: 400 }),
      {
        ...makeMsg({ id: "a2", role: "assistant", text: "Answer 2", created: 500, completed: 600, finish: "stop" }),
        info: {
          id: "a2",
          role: "assistant",
          time: { created: 500, completed: 600 },
          finish: "stop",
          tokens: { input: 500, output: 200, reasoning: 0 },
        },
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/message")) return new Response(JSON.stringify(msgs), { status: 200, headers: { "Content-Type": "application/json" } });
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_usage", "oc_usage");
    await waitFor(() => {
      const root = screen.getByTestId("opencode-chat");
      expect(root.textContent).toContain("已消耗 1.0 算力");
      expect(root.textContent).toContain("已消耗 0.1 算力");
    });
  });

  it("U49: renders attached user images in both live chat and ColdHistoryView", async () => {
    const withImage = {
      id: "u_img",
      role: "user",
      time: { created: 100 },
      parts: [{ type: "text", text: "分析图像 IMG-49" }],
      files: [{ name: "cell.png", mime: "image/png", data: "iVBORw0KGgo=" }],
    };
    fetchAgentSessionDetailMock.mockResolvedValue({
      id: "prod_img",
      name: "Img",
      createdAt: "2026-12-16T00:00:00.000Z",
      messages: [],
      opencode: { version: 1, format: "opencode", exportedAt: "2026-12-16T00:01:00.000Z", messages: [withImage] },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/message")) return new Response(JSON.stringify([withImage]), { status: 200, headers: { "Content-Type": "application/json" } });
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const liveView = renderChat("prod_img", "oc_img");
    const liveImg = await screen.findByAltText("cell.png");
    expect(liveImg.getAttribute("src")).toContain("data:image/png;base64,iVBORw0KGgo=");
    liveView.unmount();

    renderWithLocale(
      <ColdHistoryView
        workspaceId="ws_1"
        sessionId="prod_img"
        locale="zh"
        title="未启动"
        body="历史保留"
        actionLabel="继续"
        onContinue={vi.fn()}
      />,
    );
    const coldImg = await screen.findByAltText("cell.png");
    expect(coldImg.getAttribute("src")).toContain("data:image/png;base64,iVBORw0KGgo=");
  });

  it("U53: canceling SkillParamDialog discards partial input without posting a prompt; insert formats composer only", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_skill"));
    useSkillsMock.mockReturnValue({
      skills: [
        {
          id: "sk_1",
          workspaceId: null,
          name: "论文审稿",
          slug: "paper-review",
          description: "评审论文",
          systemPrompt: "Review paper",
          steps: null,
          allowedTools: null,
          parameters: [{ name: "topic", label: "主题", type: "string", required: true, placeholder: "输入主题" }],
          isEnabled: true,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
      isLoading: false,
      error: undefined,
      mutate: vi.fn(),
    });
    const promptSpy = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/prompt")) {
          promptSpy(url);
          return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/message")) return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_skill", "oc_skill");
    await screen.findByTestId("opencode-chat");
    const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/paper" } });

    const option = await screen.findByRole("option");
    fireEvent.click(option);
    const dialog = await screen.findByRole("dialog", { name: "填写技能参数" });
    const paramInput = dialog.querySelector("input") as HTMLInputElement;
    fireEvent.change(paramInput, { target: { value: "HALF-PARAM" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "填写技能参数" })).toBeNull();
    expect(box.value).toBe("/paper");
    expect(promptSpy).not.toHaveBeenCalled();

    // Reopen, fill, and insert: populates composer without auto-sending.
    fireEvent.click(await screen.findByRole("option"));
    const reopened = await screen.findByRole("dialog", { name: "填写技能参数" });
    fireEvent.change(reopened.querySelector("input") as HTMLInputElement, { target: { value: "钙钛矿稳定性" } });
    fireEvent.click(screen.getByRole("button", { name: "插入到输入框" }));
    expect(box.value).toBe('/paper-review topic="钙钛矿稳定性"');
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it("U36: accepts late single-turn update without freezing and syncs a new external turn", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_u36"));
    const transcript: Array<ReturnType<typeof makeMsg>> = [];
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/prompt")) {
            transcript.push(
              makeMsg({ id: "u1_36", role: "user", text: "TAB-A-36", created: Date.now() }),
              makeMsg({
                id: "a1_36",
                role: "assistant",
                text: "Reply-A-36",
                created: Date.now() + 10,
                completed: Date.now() + 20,
                finish: "stop",
              }),
            );
            return new Response(JSON.stringify({ id: "a1_36" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.includes("/message")) {
            return new Response(JSON.stringify(transcript), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }),
      );

      renderChat("prod_u36", "oc_u36");
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(screen.getByTestId("opencode-chat")).toBeTruthy();

      const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: "TAB-A-36" } });
      fireEvent.click(screen.getByTestId("oc-send-btn"));

      // Step through FIRST_POLL_MS (250ms), commit React effects (messagesRef),
      // then advance past QUIET_MS (2600ms) + POLL_MS (2000ms) so Turn 1 settles & freezes.
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      expect(screen.getByText("Reply-A-36")).toBeTruthy();
      expect(screen.getByTestId("opencode-chat").getAttribute("data-turn-active")).toBe("false");

      // Late update on Turn 1 must appear cleanly rather than getting frozen out.
      transcript[1] = makeMsg({
        id: "a1_36",
        role: "assistant",
        text: "Reply-A-36-TRAILING",
        created: Date.now() - 3000,
        completed: Date.now(),
        finish: "stop",
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      expect(screen.getByText("Reply-A-36-TRAILING")).toBeTruthy();

      // External Tab B adds a second turn: transcript unfreezes and renders both turns in order.
      transcript.push(
        makeMsg({ id: "u2_36", role: "user", text: "TAB-B-36", created: Date.now() + 10 }),
        makeMsg({
          id: "a2_36",
          role: "assistant",
          text: "Reply-B-36",
          created: Date.now() + 20,
          completed: Date.now() + 30,
          finish: "stop",
        }),
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });

      const rows = screen.getAllByTestId("oc-message");
      expect(rows.map((el) => el.getAttribute("data-role"))).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(screen.getByText("TAB-B-36")).toBeTruthy();
      expect(screen.getByText("Reply-B-36")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("U50: overlapping poll does not resurrect optimistic user bubble after 413 failure", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_u50_race"));
    let resolvePrompt!: (r: Response) => void;
    let resolveDelayedPoll!: (r: Response) => void;
    let pollCount = 0;
    let holdNextPoll = false;
    let emitIdle!: () => void;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/event")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              emitIdle = () => {
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ type: "session.idle", properties: { sessionID: "oc_u50_race" } })}\n\n`,
                  ),
                );
              };
            },
          });
          return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        if (url.includes("/message")) {
          pollCount += 1;
          if (holdNextPoll) {
            holdNextPoll = false;
            return await new Promise<Response>((res) => {
              resolveDelayedPoll = res;
            });
          }
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/prompt")) {
          holdNextPoll = true;
          emitIdle();
          return await new Promise<Response>((res) => {
            resolvePrompt = res;
          });
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );

    renderChat("prod_u50_race", "oc_u50_race");
    await screen.findByTestId("opencode-chat");
    await waitFor(() => expect(pollCount).toBeGreaterThanOrEqual(1));

    const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;
    const huge = "L105_".repeat(500);
    fireEvent.change(box, { target: { value: huge } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));

    // Wait until overlapping poll from SSE idle is in-flight, then fail POST /prompt with 413 first.
    await waitFor(() => expect(pollCount).toBeGreaterThanOrEqual(2));
    resolvePrompt(
      new Response(JSON.stringify({ error: "Prompt exceeds maximum size", code: "payload_too_large" }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await waitFor(() => expect(screen.getByTestId("oc-chat-notice").textContent).toContain("payload_too_large"));
    expect(screen.queryAllByTestId("oc-message")).toHaveLength(0);
    expect(box.value).toBe(huge);

    // Resolving the overlapping poll afterwards must NOT bring the failed placeholder back.
    resolveDelayedPoll(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }));
    await waitFor(() => expect(pollCount).toBeGreaterThanOrEqual(2));
    expect(screen.queryAllByTestId("oc-message")).toHaveLength(0);
  });

  it("U52: switches model & agent mode against Gateway and persists preferences in COS", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_u52"));
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        calls.push({ url, method, body });
        if (url.endsWith("/session/oc_u52")) {
          return new Response(
            JSON.stringify({
              id: "oc_u52",
              model: { providerID: "innoscale", id: "deepseek-v4.1-flash" },
              agent: "build",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/model") || url.includes("/agent")) {
          return new Response(null, { status: 204 });
        }
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_u52", "oc_u52");
    await screen.findByTestId("opencode-chat");

    fireEvent.click(screen.getByTestId("oc-model-trigger"));
    fireEvent.click(screen.getByTestId("oc-model-option-deepseek-v4-pro"));

    await waitFor(() => {
      expect(screen.getByTestId("oc-model-trigger").textContent).toContain("SciReasoner Max");
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: "/api/opencode/api/session/oc_u52/model",
          method: "POST",
          body: { model: { providerID: "innoscale", id: "deepseek-v4-pro" } },
        }),
      ]),
    );
    expect(updateAgentSessionPreferencesMock).toHaveBeenCalledWith("ws_1", "prod_u52", {
      model: "innoscale/deepseek-v4-pro",
    });

    fireEvent.click(screen.getByTestId("oc-mode-trigger"));
    fireEvent.click(screen.getByTestId("oc-mode-option-plan"));

    await waitFor(() => {
      expect(screen.getByTestId("oc-mode-trigger").textContent).toContain("规划");
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: "/api/opencode/api/session/oc_u52/agent",
          method: "POST",
          body: { agent: "plan" },
        }),
      ]),
    );
    expect(updateAgentSessionPreferencesMock).toHaveBeenCalledWith("ws_1", "prod_u52", {
      agentMode: "plan",
    });
  });

  it("U52: reverts selection and shows notice when Gateway rejects model or agent switch", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_u52_err"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/session/oc_u52_err")) {
          return new Response(
            JSON.stringify({
              id: "oc_u52_err",
              model: { providerID: "innoscale", id: "deepseek-v4.1-flash" },
              agent: "build",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (method === "POST" && (url.includes("/model") || url.includes("/agent"))) {
          return new Response("upstream rejected preference", { status: 500 });
        }
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_u52_err", "oc_u52_err");
    await screen.findByTestId("opencode-chat");
    expect(screen.getByTestId("oc-model-trigger").textContent).toContain("SciReasoner Medium");
    expect(screen.getByTestId("oc-mode-trigger").textContent).toContain("智能体");

    fireEvent.click(screen.getByTestId("oc-model-trigger"));
    fireEvent.click(screen.getByTestId("oc-model-option-deepseek-v4-pro"));

    await waitFor(() => {
      expect(screen.getByTestId("oc-chat-notice").textContent).toContain("upstream rejected preference");
    });
    expect(screen.getByTestId("oc-model-trigger").textContent).toContain("SciReasoner Medium");
    expect(updateAgentSessionPreferencesMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("oc-mode-trigger"));
    fireEvent.click(screen.getByTestId("oc-mode-option-explore"));

    await waitFor(() => {
      expect(screen.getByTestId("oc-mode-trigger").textContent).toContain("智能体");
    });
    expect(screen.getByTestId("oc-chat-notice").textContent).toContain("upstream rejected preference");
    expect(updateAgentSessionPreferencesMock).not.toHaveBeenCalled();
  });

  it("U52: restores COS model & agent preferences on mount and syncs a fresh sandbox", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue({
      ...emptyDetail("prod_u52_restore"),
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });
    const synced: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        if (method === "POST") synced.push({ url, method, body });
        if (url.endsWith("/session/oc_u52_restore")) {
          return new Response(
            JSON.stringify({
              id: "oc_u52_restore",
              model: { providerID: "innoscale", id: "deepseek-v4.1-flash" },
              agent: "build",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/model") || url.includes("/agent")) {
          return new Response(null, { status: 204 });
        }
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_u52_restore", "oc_u52_restore");

    await waitFor(() => {
      expect(screen.getByTestId("oc-model-trigger").textContent).toContain("SciReasoner Max");
      expect(screen.getByTestId("oc-mode-trigger").textContent).toContain("规划");
    });
    await waitFor(() => {
      expect(synced).toEqual(
        expect.arrayContaining([
          {
            url: "/api/opencode/api/session/oc_u52_restore/model",
            method: "POST",
            body: { model: { providerID: "innoscale", id: "deepseek-v4-pro" } },
          },
          {
            url: "/api/opencode/api/session/oc_u52_restore/agent",
            method: "POST",
            body: { agent: "plan" },
          },
        ]),
      );
    });
  });

  it("U50: auto-converts >=20k paste into a text attachment and sends it as a file attachment", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_u50_paste"));
    const promptBodies: Array<{ text?: string; files?: Array<{ uri?: string; mime?: string; name?: string }> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/prompt")) {
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          promptBodies.push(parsed);
          return new Response(JSON.stringify({ id: "u_paste" }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_u50_paste", "oc_u50_paste");
    await screen.findByTestId("opencode-chat");
    const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;

    const pasted22k = "P".repeat(22_000);
    fireEvent.paste(box, {
      clipboardData: {
        items: [],
        getData: (type: string) => (type === "text/plain" ? pasted22k : ""),
      },
    });

    const att = await screen.findByTestId("oc-text-attachment");
    expect(att.textContent).toContain("22,000");
    expect(box.value).toBe("");

    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(promptBodies).toHaveLength(1));
    expect(promptBodies[0].text).toBe("请阅读并分析附件内容");
    expect(promptBodies[0].files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mime: "text/plain",
          name: expect.stringMatching(/\.txt$/),
          uri: expect.stringMatching(/^data:text\/plain;charset=utf-8;base64,/),
        }),
      ]),
    );
    expect(screen.getByTestId("oc-message-file")).toBeTruthy();
  });

  it("U50: shows length warning at >=20k chars, over-limit state >100k, and converts via button", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_u50_hint"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_u50_hint", "oc_u50_hint");
    await screen.findByTestId("opencode-chat");
    const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;

    fireEvent.change(box, { target: { value: "L".repeat(25_000) } });
    const warnHint = await screen.findByTestId("oc-length-hint");
    expect(warnHint.getAttribute("data-over-limit")).toBe("false");

    fireEvent.change(box, { target: { value: "X".repeat(105_000) } });
    expect(screen.getByTestId("oc-length-hint").getAttribute("data-over-limit")).toBe("true");

    fireEvent.click(screen.getByTestId("oc-convert-attachment-btn"));
    expect((screen.getByTestId("oc-composer-input") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByTestId("oc-length-hint")).toBeNull();
    expect(screen.getByTestId("oc-text-attachment").textContent).toContain("105,000");
  });

  it("U51: restores COS draft when local storage is empty, syncs storage events across tabs, and debounces/clears COS draft", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue({
      ...emptyDetail("prod_u51_cos"),
      draft: "COS_REMOTE_DRAFT",
    });
    const promptBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/prompt")) {
          promptBodies.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ id: "u_draft_send" }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/message")) {
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_u51_cos", "oc_u51_cos");
    await screen.findByTestId("opencode-chat");
    const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;

    await waitFor(() => {
      expect(box.value).toBe("COS_REMOTE_DRAFT");
    });

    // Simulate receiving an external storage event without echoing back into localStorage.
    localStorage.removeItem("innoscale:chat-draft:prod_u51_cos");
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "innoscale:chat-draft:prod_u51_cos",
          newValue: "TAB_B_DRAFT",
        }),
      );
    });
    expect(box.value).toBe("TAB_B_DRAFT");
    expect(sessionStorage.getItem("innoscale:chat-draft:prod_u51_cos")).toBe("TAB_B_DRAFT");
    expect(localStorage.getItem("innoscale:chat-draft:prod_u51_cos")).toBeNull();

    fireEvent.change(box, { target: { value: "TYPED_SYNC_DRAFT" } });
    await waitFor(
      () => {
        expect(updateAgentSessionPreferencesMock).toHaveBeenCalledWith("ws_1", "prod_u51_cos", {
          draft: "TYPED_SYNC_DRAFT",
        });
      },
      { timeout: 2500 },
    );

    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(promptBodies).toHaveLength(1));
    await waitFor(() => {
      expect(updateAgentSessionPreferencesMock).toHaveBeenCalledWith("ws_1", "prod_u51_cos", {
        draft: "",
      });
    });
    expect(localStorage.getItem("innoscale:chat-draft:prod_u51_cos")).toBeNull();
    expect(sessionStorage.getItem("innoscale:chat-draft:prod_u51_cos")).toBeNull();
  });

  it("formats 502 and sandbox_not_found prompt failures cleanly without raw JSON", async () => {
    fetchAgentSessionDetailMock.mockResolvedValue(emptyDetail("prod_502"));
    let body = JSON.stringify({ error: "Agent runtime is unavailable" });
    let status = 502;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/prompt")) {
          return new Response(body, {
            status,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/message")) return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    renderChat("prod_502", "oc_502");
    await screen.findByTestId("opencode-chat");
    const box = screen.getByTestId("oc-composer-input") as HTMLTextAreaElement;

    fireEvent.change(box, { target: { value: "Hello 502" } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(screen.getByTestId("oc-chat-notice")).toBeInTheDocument());
    let noticeText = screen.getByTestId("oc-chat-notice").textContent ?? "";
    expect(noticeText).not.toContain("{");
    expect(noticeText).not.toContain("Agent runtime is unavailable");
    expect(noticeText).toMatch(/沙箱连接已断开或已被回收|Sandbox connection was lost or reclaimed/);

    status = 404;
    body = JSON.stringify({ error: "Sandbox missing", code: "sandbox_not_found" });
    fireEvent.change(box, { target: { value: "Hello 404" } });
    fireEvent.click(screen.getByTestId("oc-send-btn"));
    await waitFor(() => expect(screen.getByTestId("oc-chat-notice")).toBeInTheDocument());
    noticeText = screen.getByTestId("oc-chat-notice").textContent ?? "";
    expect(noticeText).not.toContain("{");
    expect(noticeText).not.toContain("sandbox_not_found");
    expect(noticeText).toMatch(/沙箱连接已断开或已被回收|Sandbox connection was lost or reclaimed/);
  });
});

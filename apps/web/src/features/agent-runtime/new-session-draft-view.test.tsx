import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { AgentRuntimeError, type AgentRuntimeApi, type AgentRuntimeInfo } from "@/api/opencode-runtime";
import type { AgentRuntimeConfig } from "@/api/runtime-config";
import { LOCALE_COOKIE } from "@/i18n";
import { LocaleProvider } from "@/i18n/locale-provider";
import type { AgentSession, AgentSessionsList } from "@/lib/agent/agent-history-client";
import { AgentRuntimeProvider } from "./agent-runtime-provider";
import { NewSessionDraftView } from "./new-session-draft-view";

const createAgentSessionMock = vi.fn<(workspaceId: string) => Promise<{ session: AgentSession; sessions: AgentSession[] }>>();
const deleteAgentSessionMock = vi.fn<(workspaceId: string, sessionId: string) => Promise<AgentSessionsList>>();

vi.mock("@/lib/agent/agent-history-client", () => ({
  createAgentSession: (workspaceId: string) => createAgentSessionMock(workspaceId),
  deleteAgentSession: (workspaceId: string, sessionId: string) => deleteAgentSessionMock(workspaceId, sessionId),
}));

const OPENCODE: AgentRuntimeConfig = {
  agentRuntime: "opencode",
  opencodeGatewayBaseUrl: "/api/opencode",
  opencodeAppBaseUrl: "/opencode-app",
  activePin: "v2.4.2",
  source: "build",
  warning: null,
};

function readyInfo(sessionId = "ses-new"): AgentRuntimeInfo {
  return {
    productSessionId: sessionId,
    opencodeSessionId: `oc_${sessionId}`,
    runtimePin: "v2.4.2",
    gatewayBaseUrl: "/api/opencode",
    state: "ready",
    progress: null,
    error: null,
    billing: null,
  };
}

function makeSession(id: string): AgentSession {
  return { id, name: "新对话1", createdAt: "2026-12-24T00:00:00.000Z" };
}

beforeEach(() => {
  document.cookie = `${LOCALE_COOKIE}=zh; path=/`;
  createAgentSessionMock.mockReset();
  deleteAgentSessionMock.mockReset();
  deleteAgentSessionMock.mockResolvedValue({ sessions: [], activeSessionId: "" });
});

afterEach(() => {
  cleanup();
});

function renderDraft(options: {
  continueFn?: AgentRuntimeApi["continue"];
  onSessionReady?: ReturnType<typeof vi.fn>;
  onSelectSession?: ReturnType<typeof vi.fn>;
} = {}) {
  const api: AgentRuntimeApi = {
    get: vi.fn(),
    open: vi.fn(),
    continue: options.continueFn ?? vi.fn().mockResolvedValue(readyInfo()),
  };
  const onSessionReady = options.onSessionReady ?? vi.fn();
  const onSelectSession = options.onSelectSession ?? vi.fn();

  render(
    <MemoryRouter initialEntries={["/"]}>
      <LocaleProvider>
        <AgentRuntimeProvider config={OPENCODE} runtimeApi={api}>
          <NewSessionDraftView
            workspaceId="ws-1"
            onSessionReady={onSessionReady}
            onSelectSession={onSelectSession}
          />
        </AgentRuntimeProvider>
      </LocaleProvider>
    </MemoryRouter>,
  );

  return { api, onSessionReady, onSelectSession };
}

describe("NewSessionDraftView (Bug 4 Option A)", () => {
  it("does not create a server session until the user submits a prompt", () => {
    renderDraft();
    expect(screen.getByTestId("new-session-draft")).toBeInTheDocument();
    expect(createAgentSessionMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("new-session-draft-send")).toBeDisabled();
  });

  it("rolls back the newly created session and preserves the draft prompt when continue fails with 502", async () => {
    const session = makeSession("ses-draft-fail");
    createAgentSessionMock.mockResolvedValue({ session, sessions: [session] });
    const { onSessionReady } = renderDraft({
      continueFn: vi.fn().mockRejectedValue(new AgentRuntimeError("failed", "502 bad gateway", 502)),
    });

    const textarea = screen.getByTestId("new-session-draft-input");
    fireEvent.change(textarea, { target: { value: "分析实验设计问题" } });
    fireEvent.click(screen.getByTestId("new-session-draft-send"));

    await waitFor(() => expect(deleteAgentSessionMock).toHaveBeenCalledWith("ws-1", "ses-draft-fail"));
    expect(onSessionReady).not.toHaveBeenCalled();
    expect(screen.getByTestId("new-session-draft-error")).toHaveTextContent("Agent 运行环境启动失败");
    expect(screen.getByTestId("new-session-draft-input")).toHaveValue("分析实验设计问题");
  });

  it("rolls back and displays QuotaCard when continue refuses with 429 quota_exceeded", async () => {
    const session = makeSession("ses-draft-quota");
    createAgentSessionMock.mockResolvedValue({ session, sessions: [session] });
    const quotaErr = new AgentRuntimeError("quota_exceeded", "quota full", 429, "", {
      quota: { limit: 2, active: [{ productSessionId: "ses-busy-a", name: "忙碌会话A" }] },
    });
    renderDraft({ continueFn: vi.fn().mockRejectedValue(quotaErr) });

    fireEvent.change(screen.getByTestId("new-session-draft-input"), { target: { value: "帮我检查论文" } });
    fireEvent.click(screen.getByTestId("new-session-draft-send"));

    await waitFor(() => expect(deleteAgentSessionMock).toHaveBeenCalledWith("ws-1", "ses-draft-quota"));
    expect(await screen.findByText("已达到并发上限")).toBeInTheDocument();
    expect(screen.getByTestId("quota-release-ses-busy-a")).toBeInTheDocument();

    // User can go back to edit without losing their prompt.
    fireEvent.click(screen.getByRole("button", { name: "返回修改问题" }));
    expect(screen.getByTestId("new-session-draft-input")).toHaveValue("帮我检查论文");
  });

  it("commits the created session and forwards firstPrompt when continue succeeds", async () => {
    const session = makeSession("ses-ok");
    const sessions = [session];
    createAgentSessionMock.mockResolvedValue({ session, sessions });
    const { api, onSessionReady } = renderDraft();

    fireEvent.change(screen.getByTestId("new-session-draft-input"), { target: { value: "  总结今天的数据  " } });
    fireEvent.click(screen.getByTestId("new-session-draft-send"));

    await waitFor(() =>
      expect(onSessionReady).toHaveBeenCalledWith({
        sessions,
        session,
        firstPrompt: "总结今天的数据",
      }),
    );
    expect(api.continue).toHaveBeenCalledWith("ws-1", "ses-ok", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(deleteAgentSessionMock).not.toHaveBeenCalled();
  });
});

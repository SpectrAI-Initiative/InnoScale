import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/locale-provider";
import type { AgentSession } from "@/lib/hooks/use-agent-sessions";
import type { Workspace } from "@/types";
import { WorkspaceRail } from "./workspace-rail";

vi.mock("@/lib/hooks/use-auth", () => ({
  useAuthUser: () => ({
    user: {
      id: "user_1",
      email: "tester@example.com",
      name: "Tester",
      role: "user" as const,
      isActive: true,
      lastLoginAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    authMode: "local" as const,
    isAuthDisabled: false,
    sessionExpiresAt: null,
    isLoading: false,
    error: undefined,
    expired: false,
    mutate: vi.fn(),
  }),
}));

vi.mock("@/lib/auth/logout-client", () => ({
  logoutThroughIdentityProvider: vi.fn(),
}));

const WORKSPACE: Workspace = {
  id: "ws_1",
  name: "Test Workspace",
  folderPath: "/tmp/ws_1",
  description: null,
  isGitRepo: false,
  gitRemoteUrl: null,
  lastOpenedAt: "2026-12-16T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
};

function makeSession(index: number, updatedAt?: string): AgentSession {
  return {
    id: `ses_${index}`,
    name: `Batch Session ${index}`,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function renderRail(sessions: AgentSession[], activeSessionId = sessions[0]?.id ?? "ses_1") {
  return render(
    <MemoryRouter>
      <LocaleProvider>
        <WorkspaceRail
          workspaces={[WORKSPACE]}
          current={WORKSPACE}
          sessions={sessions}
          activeSessionId={activeSessionId}
          researchSessions={[]}
          activeResearchId={null}
          researchActive={false}
          menuOpen={false}
          onToggleMenu={vi.fn()}
          onCloseMenu={vi.fn()}
          onBrand={vi.fn()}
          onSelectWorkspace={vi.fn()}
          onCreateWorkspace={vi.fn()}
          onRenameWorkspace={vi.fn()}
          onDeleteWorkspace={vi.fn()}
          onSelectSession={vi.fn()}
          onRenameSession={vi.fn()}
          onDeleteSession={vi.fn()}
          onCreateSession={vi.fn()}
          onSelectResearch={vi.fn()}
          onCreateResearch={vi.fn()}
          onRenameResearch={vi.fn()}
          onDeleteResearch={vi.fn()}
          onOpenSettings={vi.fn()}
          settingsActive={false}
        />
      </LocaleProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
  document.cookie = "innoscale_locale=zh";
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WorkspaceRail (U41)", () => {
  it("hides search input when fewer than 6 sessions and preserves stable updatedAt descending order", () => {
    const sessions: AgentSession[] = [
      makeSession(1, "2026-12-10T00:00:00.000Z"),
      makeSession(2, "2026-12-12T00:00:00.000Z"),
      makeSession(3, "2026-12-12T00:00:00.000Z"),
      makeSession(4, "2026-12-14T00:00:00.000Z"),
      makeSession(5, "2026-12-11T00:00:00.000Z"),
    ];

    const { container } = renderRail(sessions, "ses_1");
    expect(screen.queryByTestId("rail-session-search")).toBeNull();
    const names = Array.from(container.querySelectorAll(".p21-tn")).map((el) => el.textContent);
    expect(names).toEqual([
      "Batch Session 4",
      "Batch Session 2",
      "Batch Session 3",
      "Batch Session 5",
      "Batch Session 1",
    ]);
  });

  it("shows search input for 55 sessions, filters matches, renders empty state, and clears back to all", () => {
    const sessions = Array.from({ length: 55 }, (_, i) =>
      makeSession(i + 1, "2026-12-01T08:00:00.000Z"),
    );

    const { container } = renderRail(sessions, "ses_55");
    const search = screen.getByTestId("rail-session-search") as HTMLInputElement;
    expect(container.querySelectorAll(".p21-t:not(.dr-item)")).toHaveLength(55);

    fireEvent.change(search, { target: { value: "Session 55" } });
    const filteredNames = Array.from(container.querySelectorAll(".p21-tn")).map((el) => el.textContent);
    expect(filteredNames).toEqual(["Batch Session 55"]);

    fireEvent.change(search, { target: { value: "__no_match__" } });
    expect(screen.getByTestId("rail-session-empty").textContent).toContain("无匹配对话");

    fireEvent.click(screen.getByTestId("rail-session-search-clear"));
    expect(search.value).toBe("");
    expect(container.querySelectorAll(".p21-t:not(.dr-item)")).toHaveLength(55);
  });
});

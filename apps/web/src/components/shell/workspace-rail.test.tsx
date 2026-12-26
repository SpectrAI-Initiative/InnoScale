import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/locale-provider";
import type { Workspace } from "@/types";
import { WorkspaceRail } from "./workspace-rail";

vi.mock("@/lib/hooks/use-auth", () => ({
  useAuthUser: () => ({ user: null }),
}));

const WORKSPACE: Workspace = {
  id: "ws-1",
  name: "Test Workspace",
  folderPath: "/tmp/ws-1",
  description: null,
  isGitRepo: false,
  gitRemoteUrl: null,
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function renderRail(options: { sessionsHydrated?: boolean; onCreateSession?: () => void } = {}) {
  const onCreateSession = options.onCreateSession ?? vi.fn();
  render(
    <MemoryRouter>
      <LocaleProvider>
        <WorkspaceRail
          workspaces={[WORKSPACE]}
          current={WORKSPACE}
          sessions={[]}
          sessionsHydrated={options.sessionsHydrated}
          activeSessionId=""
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
          onCreateSession={onCreateSession}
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
  return { onCreateSession };
}

describe("WorkspaceRail", () => {
  afterEach(() => cleanup());

  it("disables 新建对话任务 before sessions are hydrated", () => {
    const { onCreateSession } = renderRail({ sessionsHydrated: false });
    const button = screen.getByRole("button", { name: "新建对话任务" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onCreateSession).not.toHaveBeenCalled();
  });

  it("enables 新建对话任务 once sessions are hydrated", () => {
    const { onCreateSession } = renderRail({ sessionsHydrated: true });
    const button = screen.getByRole("button", { name: "新建对话任务" });
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(onCreateSession).toHaveBeenCalledTimes(1);
  });
});

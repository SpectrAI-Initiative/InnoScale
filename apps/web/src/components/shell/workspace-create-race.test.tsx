import { expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { useState } from "react";
import { WorkspaceScreen } from "./workspace-screen";

const created = Promise.withResolvers<void>();
vi.mock("@/lib/hooks/use-agent-sessions", () => ({
  useAgentSessions: () => {
    const [id, setId] = useState("A");
    return {
      sessions: [{ id, name: id }], activeSessionId: id, hydrated: true,
      createSession: async () => { await created.promise; setId("B"); return { id: "B" }; },
    };
  },
}));
vi.mock("@/lib/hooks/use-storage-scope", () => ({ useStorageScope: () => ({ scope: "user" }), scopeKey: (_scope: string, key: string) => key }));
vi.mock("@/lib/hooks/use-workspaces", () => ({ useWorkspaces: () => ({ workspaces: [] }) }));
vi.mock("@/lib/hooks/use-deep-research", () => ({ useDeepResearchSessions: () => ({ sessions: [] }) }));
vi.mock("@/lib/shell/router", () => ({ useShellRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/i18n", () => ({ useTranslations: () => String }));
vi.mock("@/features/agent-runtime/host-overview", () => ({ HostOverviewProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/features/agent-runtime/host-capsule", () => ({ HostCapsule: () => null }));
vi.mock("@/features/agent-runtime/agent-runtime-view", () => ({
  AgentRuntimeView: ({ sessionId }: { sessionId: string }) => <textarea aria-label={sessionId} />,
}));
vi.mock("./workspace-rail", () => ({
  WorkspaceRail: ({ onCreateSession }: { onCreateSession: () => void }) => <button onClick={onCreateSession}>new</button>,
}));
vi.mock("./library-view", () => ({ LibraryView: () => null }));
vi.mock("./sidebar-resize-handle", () => ({ SidebarResizeHandle: () => null }));
vi.mock("./use-workspace-sidebar-layout", () => ({ useWorkspaceSidebarLayout: () => ({}) }));
vi.mock("@/components/workspaces/create-workspace-dialog", () => ({ CreateWorkspaceDialog: () => null }));
vi.mock("@/components/preview/file-preview-panel", () => ({ FilePreviewPanel: () => null }));
vi.mock("@/components/ui/confirm-dialog", () => ({ ConfirmDialog: () => null, useConfirmDialog: () => ({}) }));

it("removes composer A immediately and binds only B when the delayed create resolves", async () => {
  render(<MemoryRouter><WorkspaceScreen workspace={{
    id: "ws", name: "workspace", folderPath: "/ws", description: null,
    isGitRepo: false, gitRemoteUrl: null, lastOpenedAt: "", updatedAt: "", createdAt: "",
  }} workspaceRoots={[]} /></MemoryRouter>);
  const previous = screen.getByLabelText("A");
  fireEvent.click(screen.getByText("new"));
  expect(previous.isConnected).toBe(false);
  expect(screen.queryByRole("textbox")).toBeNull();
  await act(async () => { created.resolve(); });
  const next = screen.getByLabelText("B");
  fireEvent.change(next, { target: { value: "for B" } });
  expect(next).toHaveValue("for B");
  expect(previous).toHaveValue("");
});

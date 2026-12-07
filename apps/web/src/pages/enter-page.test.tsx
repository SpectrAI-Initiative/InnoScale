import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { PublicUser } from "@/types/auth";
import type { Workspace } from "@/types";
import { EnterPage } from "./enter-page";

const auth = vi.hoisted(() => ({
  user: null as PublicUser | null,
  isAuthDisabled: false,
  isLoading: false,
  mutate: vi.fn(async () => undefined),
}));

const workspaces = vi.hoisted(() => ({
  workspaces: [] as Workspace[],
  isLoading: false,
}));

const apiRequest = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock("@/lib/hooks/use-auth", () => ({
  useAuthUser: () => auth,
}));

vi.mock("@/lib/hooks/use-workspaces", () => ({
  useWorkspaces: () => workspaces,
}));

vi.mock("@/api/http", () => ({
  apiRequest: ((...args: unknown[]) => apiRequest(...(args as [unknown, ...unknown[]]))) as typeof apiRequest,
}));

const USER: PublicUser = {
  id: "user-1",
  email: "user@innoscale.cn",
  name: "研究员",
  role: "user",
  isActive: true,
  lastLoginAt: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/enter" element={<EnterPage />} />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  auth.user = null;
  auth.isAuthDisabled = false;
  auth.isLoading = false;
  auth.mutate.mockClear();
  workspaces.workspaces = [];
  workspaces.isLoading = false;
  apiRequest.mockReset();
  apiRequest.mockResolvedValue({});
});

describe("EnterPage", () => {
  it("sends an anonymous visitor to login", () => {
    renderAt("/enter");
    expect(screen.getByTestId("location")).toHaveTextContent("/login?next=%2Fenter");
  });

  it("asks for a nickname when the account has none", () => {
    auth.user = { ...USER, name: "  " };
    renderAt("/enter?register=complete&next=%2Fworkspace%2Fws-1");
    expect(screen.getByRole("heading", { name: "设置昵称" })).toBeInTheDocument();
    expect(screen.getByLabelText("昵称")).toBeInTheDocument();
  });

  it("continues to the saved destination once the nickname is already set", () => {
    auth.user = USER;
    renderAt("/enter?register=complete&next=%2Fworkspace%2Fws-1");
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/ws-1");
  });

  it("opens the most recently used workspace", () => {
    auth.user = USER;
    workspaces.workspaces = [
      workspace("older", "2026-01-01T00:00:00.000Z"),
      workspace("newer", "2026-06-01T00:00:00.000Z"),
    ];
    renderAt("/enter");
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/newer");
  });

  it("saves the nickname and leaves for the destination", async () => {
    auth.user = { ...USER, name: "" };
    const replace = vi.fn();
    const location = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...location, replace },
    });
    renderAt("/enter?register=complete&next=%2F");

    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "阿刻" } });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));

    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("/api/user/profile", {
      method: "PATCH",
      body: { name: "阿刻" },
    }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    Object.defineProperty(window, "location", { configurable: true, value: location });
  });
});

function workspace(id: string, lastOpenedAt: string): Workspace {
  return {
    id,
    name: id,
    folderPath: `/work/${id}`,
    description: null,
    isGitRepo: false,
    gitRemoteUrl: null,
    lastOpenedAt,
    createdAt: lastOpenedAt,
    updatedAt: lastOpenedAt,
  };
}

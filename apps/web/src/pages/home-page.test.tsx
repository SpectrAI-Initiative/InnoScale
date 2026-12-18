import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { PublicUser } from "@/types/auth";
import type { Workspace } from "@/types";
import { LocaleProvider } from "@/i18n/locale-provider";
import { HomePage } from "./home-page";

const auth = vi.hoisted(() => ({
  user: {
    id: "user-1",
    email: "user@innoscale.cn",
    name: "研究员",
    role: "user",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as PublicUser | null,
  isAuthDisabled: false,
  isLoading: false,
  expired: false,
}));

const workspaces = vi.hoisted(() => ({
  workspaces: [] as Workspace[],
  isLoading: false,
  error: undefined as Error | undefined,
  mutate: vi.fn(),
}));

vi.mock("@/lib/hooks/use-auth", () => ({
  useAuthUser: () => auth,
}));

vi.mock("@/lib/hooks/use-workspaces", () => ({
  useWorkspaces: () => workspaces,
}));

vi.mock("@/lib/hooks/use-workspace-roots", () => ({
  useWorkspaceRoots: () => ["/research/users/demo"],
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function renderHome(initialEntry = "/") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocaleProvider>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </LocaleProvider>
    </MemoryRouter>,
  );
}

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

beforeEach(() => {
  // jsdom has <dialog> but not the modal methods. Opening still has to mark it open.
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void; close?: () => void };
  if (typeof proto.showModal !== "function") {
    proto.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
  }
  if (typeof proto.close !== "function") {
    proto.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});

afterEach(() => {
  cleanup();
  auth.user = {
    id: "user-1",
    email: "user@innoscale.cn",
    name: "研究员",
    role: "user",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  workspaces.workspaces = [];
  workspaces.isLoading = false;
  workspaces.error = undefined;
  workspaces.mutate.mockClear();
});

describe("HomePage", () => {
  it("resumes the nickname step on a signed-in home visit", () => {
    auth.user = { ...auth.user!, name: " " };
    renderHome();
    expect(screen.getByTestId("location")).toHaveTextContent("/enter");
  });

  it("keeps a signed-out visitor on the conversation page", () => {
    auth.user = null;
    renderHome();
    expect(screen.getByText("今天想推进哪项研究？")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登录后开启科研会话与研究成果会保存在这里" })).toBeInTheDocument();
    expect(screen.queryByTestId("location")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /创建工作空间/ })).not.toBeInTheDocument();
  });

  it("opens the blurred account dialog on the conversation page, and closes back to it", () => {
    auth.user = null;
    renderHome();
    fireEvent.click(screen.getAllByRole("button", { name: "登录" })[0]);
    const dialog = screen.getByRole("dialog", { name: "InnoScale 账号" });
    expect(dialog.querySelector(".gld-backdrop")).not.toBeNull();
    expect(screen.getByTitle("InnoScale 账号")).toHaveAttribute(
      "src",
      "/api/auth/oidc/start?next=%2Flogin%3Fembedded%3D1%26next%3D%252Fenter&prompt=login",
    );
    expect(screen.getByText("今天想推进哪项研究？")).toBeInTheDocument();
    expect(screen.queryByTestId("location")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭账号弹窗" }));
    expect(screen.queryByRole("dialog", { name: "InnoScale 账号" })).not.toBeInTheDocument();
    expect(screen.getByText("今天想推进哪项研究？")).toBeInTheDocument();
  });

  it("keeps the account dialog open when the frame takes focus, and Escape still closes it", () => {
    auth.user = null;
    renderHome();
    fireEvent.click(screen.getAllByRole("button", { name: "登录" })[0]);
    const dialog = screen.getByRole("dialog", { name: "InnoScale 账号" });
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));
    expect(screen.getByRole("dialog", { name: "InnoScale 账号" })).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "InnoScale 账号" })).not.toBeInTheDocument();
  });

  it("opens the account dialog for gateway oneid=continue email action links and dismisses cleanly", () => {
    auth.user = null;
    renderHome("/?oneid=continue&key=tok-1&client_id=innoscale-daily&tab_id=t1");
    expect(screen.getByRole("dialog", { name: "InnoScale 账号" })).toBeInTheDocument();
    expect(screen.getByTitle("InnoScale 账号")).toHaveAttribute(
      "src",
      "/auth/realms/innoscale/login-actions/action-token?key=tok-1&client_id=innoscale-daily&tab_id=t1",
    );
    fireEvent.click(screen.getByRole("button", { name: "关闭账号弹窗" }));
    expect(screen.queryByRole("dialog", { name: "InnoScale 账号" })).not.toBeInTheDocument();
    expect(screen.getByText("今天想推进哪项研究？")).toBeInTheDocument();
  });

  it("ignores oneid=continue when key is missing", () => {
    auth.user = null;
    renderHome("/?oneid=continue");
    expect(screen.queryByRole("dialog", { name: "InnoScale 账号" })).not.toBeInTheDocument();
    expect(screen.getByText("今天想推进哪项研究？")).toBeInTheDocument();
  });

  it("opens the most recently used workspace", () => {
    workspaces.workspaces = [
      workspace("older", "2026-01-01T00:00:00.000Z"),
      workspace("newer", "2026-06-01T00:00:00.000Z"),
    ];
    renderHome();
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/newer");
    expect(screen.queryByText("Welcome to")).not.toBeInTheDocument();
  });

  it("keeps the create form when the account has no workspace", () => {
    renderHome();
    expect(screen.getByRole("heading", { name: /创建工作空间/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建并进入" })).toBeEnabled();
    expect(screen.queryByText("Welcome to")).not.toBeInTheDocument();
  });

  it("does not treat a failed list as an empty account", () => {
    workspaces.error = new Error("down");
    renderHome();
    expect(screen.getByText("工作空间列表暂时打不开")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /创建工作空间/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("location")).not.toBeInTheDocument();
  });
});

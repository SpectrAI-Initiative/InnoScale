import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { PublicUser } from "@/types/auth";
import { LocaleProvider } from "@/i18n/locale-provider";
import { AdminUsersPage } from "./admin-users-page";

const auth = vi.hoisted(() => ({
  user: null as PublicUser | null,
  isAuthDisabled: false,
  isLoading: false,
}));

vi.mock("@/lib/hooks/use-auth", () => ({
  useAuthUser: () => auth,
}));

const ADMIN: PublicUser = {
  id: "admin-1",
  email: "admin@innoscale.cn",
  name: "Admin",
  role: "admin",
  isActive: true,
  lastLoginAt: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};
const MEMBER: PublicUser = { ...ADMIN, id: "user-1", email: "user@innoscale.cn", name: "Member", role: "user" };

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function renderAt(path = "/admin/users") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <LocaleProvider>
        <Routes>
          <Route path="/admin/users" element={<AdminUsersPage />} />
          <Route path="*" element={<div>workspace list</div>} />
        </Routes>
        <LocationProbe />
      </LocaleProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  auth.user = MEMBER;
  auth.isAuthDisabled = false;
  auth.isLoading = false;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ users: [ADMIN, MEMBER], singleAdmin: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  ));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AdminUsersPage", () => {
  it("sends a regular user back to the workspace list", async () => {
    renderAt();
    expect(await screen.findByText("workspace list")).toBeInTheDocument();
    expect(screen.queryByText("User management")).toBeNull();
  });

  it("sends everyone back while authentication is disabled", async () => {
    auth.user = ADMIN;
    auth.isAuthDisabled = true;
    renderAt();
    expect(await screen.findByText("workspace list")).toBeInTheDocument();
  });

  it("shows the user table to an administrator", async () => {
    auth.user = ADMIN;
    renderAt();
    expect(await screen.findByText("User management")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/users");
    expect(screen.getByText("admin@innoscale.cn")).toBeInTheDocument();
    expect(screen.getByText("user@innoscale.cn")).toBeInTheDocument();
    // The only administrator cannot be demoted or deleted.
    const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
    expect(deleteButtons).toHaveLength(2);
    expect(deleteButtons[0]).toBeDisabled();
    expect(deleteButtons[1]).toBeEnabled();
    expect(screen.getByText("2 account(s)")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/admin/users", expect.objectContaining({ credentials: "include" }));
  });
});

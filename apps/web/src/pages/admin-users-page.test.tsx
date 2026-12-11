import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
let suspensions: Array<{ userId: string; suspendedAt: string; suspendedReason: string | null }> = [];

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
  suspensions = [];
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url === "/api/admin/billing/suspensions") return json({ suspensions });
    if (url === "/api/admin/billing/suspension" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { userId: string; suspended: boolean; reason: string };
      suspensions = body.suspended ? [{ userId: body.userId, suspendedAt: "2026-12-11T02:00:00.000Z", suspendedReason: body.reason }] : [];
      return json({ userId: body.userId, suspended: body.suspended, releasedSandboxes: 1 });
    }
    return json({ users: [ADMIN, MEMBER], singleAdmin: true });
  }));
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

  it("suspends a user's billing with a reason, then resumes it", async () => {
    auth.user = ADMIN;
    vi.stubGlobal("prompt", vi.fn().mockReturnValue("abuse"));
    renderAt();
    const suspend = await screen.findAllByRole("button", { name: "Suspend billing" });
    fireEvent.click(suspend[1]);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/api/admin/billing/suspension", expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ userId: "user-1", suspended: true, reason: "abuse" }),
      })),
    );
    expect(await screen.findByRole("button", { name: "Resume billing" })).toBeInTheDocument();
    expect(screen.getByText("Suspended")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Resume billing" }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/api/admin/billing/suspension", expect.objectContaining({
        body: JSON.stringify({ userId: "user-1", suspended: false, reason: "" }),
      })),
    );
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Suspend billing" })).toHaveLength(2));
  });

  it("does not suspend without a reason", async () => {
    auth.user = ADMIN;
    vi.stubGlobal("prompt", vi.fn().mockReturnValue(""));
    renderAt();
    fireEvent.click((await screen.findAllByRole("button", { name: "Suspend billing" }))[1]);
    expect(fetch).not.toHaveBeenCalledWith("/api/admin/billing/suspension", expect.anything());
  });
});

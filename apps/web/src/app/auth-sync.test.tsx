import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { toast } from "sonner";
import type { PublicUser } from "@/types/auth";
import { LocaleProvider } from "@/i18n/locale-provider";
import { markReauthentication } from "@/lib/auth/reauth";
import { broadcastAuth, parseAuthBroadcast } from "@/lib/auth/auth-broadcast";
import { AuthSync } from "./auth-sync";

const auth = vi.hoisted(() => ({
  user: null as PublicUser | null,
  expired: false,
  isLoading: false,
  isAuthDisabled: false,
  mutate: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/hooks/use-auth", () => ({ useAuthUser: () => auth }));
vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");
  return { ...actual, useNavigate: () => navigate };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));

/** BroadcastChannel is not in jsdom. The first instance is the one the module keeps. */
class FakeChannel {
  static instances: FakeChannel[] = [];
  private listeners: Array<(event: { data: unknown }) => void> = [];
  postMessage = vi.fn();
  constructor(public readonly name: string) {
    FakeChannel.instances.push(this);
  }
  addEventListener(_type: string, listener: (event: { data: unknown }) => void) {
    this.listeners.push(listener);
  }
  removeEventListener() {
    this.listeners = [];
  }
  receive(data: unknown) {
    for (const listener of [...this.listeners]) listener({ data });
  }
}

const USER: PublicUser = {
  id: "user-1",
  email: "user@innoscale.cn",
  name: "Member",
  role: "user",
  isActive: true,
  lastLoginAt: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

const REAUTH_FLAG = "innoscale:reauth";

function tree(path = "/") {
  return (
    <MemoryRouter initialEntries={[path]}>
      <LocaleProvider>
        <AuthSync />
      </LocaleProvider>
    </MemoryRouter>
  );
}

function renderSync(path = "/") {
  return render(tree(path));
}

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  sessionStorage.clear();
  auth.user = USER;
  auth.expired = false;
  auth.isLoading = false;
  auth.isAuthDisabled = false;
  auth.mutate = vi.fn();
  navigate.mockClear();
  vi.mocked(toast.success).mockClear();
  // Makes sure the module's channel exists and belongs to this test's class.
  broadcastAuth({ type: "logout" });
  vi.mocked(FakeChannel.instances[0].postMessage).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AuthSync", () => {
  it("says why the user had to sign in again, once per trip", async () => {
    markReauthentication();
    renderSync();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("登录已过期，已重新登录"));

    cleanup();
    renderSync();
    expect(vi.mocked(toast.success)).toHaveBeenCalledTimes(1);
  });

  it("stays quiet without the mark, and while the session is still loading", () => {
    renderSync();
    expect(toast.success).not.toHaveBeenCalled();
    cleanup();

    markReauthentication();
    auth.isLoading = true;
    renderSync();
    expect(toast.success).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(REAUTH_FLAG)).toBe("1");
  });

  it("tells the other tabs and marks the trip when the session ends under the user", async () => {
    const view = renderSync("/workspace/ws-1");
    auth.expired = true;
    auth.user = null;
    view.rerender(tree("/workspace/ws-1"));

    await waitFor(() => expect(FakeChannel.instances[0].postMessage).toHaveBeenCalledWith({ type: "session-expired" }));
    expect(sessionStorage.getItem(REAUTH_FLAG)).toBe("1");
  });

  it("tells the other tabs, but promises nothing, on a page opened while already signed out", async () => {
    auth.expired = true;
    auth.user = null;
    renderSync("/workspace/ws-1");

    await waitFor(() => expect(FakeChannel.instances[0].postMessage).toHaveBeenCalledWith({ type: "session-expired" }));
    expect(sessionStorage.getItem(REAUTH_FLAG)).toBeNull();
  });

  it("does not call an expiry what the user chose: a sign-out in another tab", () => {
    const view = renderSync("/workspace/ws-1");
    act(() => FakeChannel.instances[0].receive({ type: "logout" }));
    auth.expired = true;
    auth.user = null;
    view.rerender(tree("/workspace/ws-1"));

    expect(sessionStorage.getItem(REAUTH_FLAG)).toBeNull();
  });

  it("does not start a sign-in trip from a public page", () => {
    auth.expired = true;
    auth.user = null;
    for (const path of ["/", "/login"]) {
      cleanup();
      vi.mocked(FakeChannel.instances[0].postMessage).mockClear();
      sessionStorage.clear();
      renderSync(path);
      expect(FakeChannel.instances[0].postMessage).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(REAUTH_FLAG)).toBeNull();
    }
  });

  it("does nothing while authentication is disabled", () => {
    auth.expired = true;
    auth.isAuthDisabled = true;
    renderSync();
    expect(FakeChannel.instances[0].postMessage).not.toHaveBeenCalled();
  });

  it("drops the cached user when another tab signed out", () => {
    renderSync("/workspace/ws-1");

    act(() => FakeChannel.instances[0].receive({ type: "logout" }));

    expect(auth.mutate).toHaveBeenCalledWith(undefined, { revalidate: false });
    expect(navigate).toHaveBeenCalledWith("/?signed_out=1&state=innoscale-signed-out", { replace: true });
  });

  it("does not navigate away from a public page on logout elsewhere", () => {
    renderSync("/");

    act(() => FakeChannel.instances[0].receive({ type: "logout" }));

    expect(auth.mutate).toHaveBeenCalledWith(undefined, { revalidate: false });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("asks the control plane again when the session ended in another tab", () => {
    renderSync("/workspace/ws-1");

    act(() => FakeChannel.instances[0].receive({ type: "session-expired" }));

    expect(auth.mutate).toHaveBeenCalledWith();
  });

  it("ignores messages that are not about the session", () => {
    renderSync("/workspace/ws-1");

    act(() => FakeChannel.instances[0].receive({ type: "something else" }));
    act(() => FakeChannel.instances[0].receive("logout"));

    expect(auth.mutate).not.toHaveBeenCalled();
  });
});

describe("parseAuthBroadcast", () => {
  it("accepts only the two known messages", () => {
    expect(parseAuthBroadcast({ type: "logout" })).toEqual({ type: "logout" });
    expect(parseAuthBroadcast({ type: "session-expired" })).toEqual({ type: "session-expired" });
    expect(parseAuthBroadcast({ type: "login" })).toBeNull();
    expect(parseAuthBroadcast(null)).toBeNull();
  });
});

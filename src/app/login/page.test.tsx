import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import LoginPage from "./page";

const completeCliBrowserHandoffMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const navigationState = vi.hoisted(() => ({ next: "/workspace" }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (effect: () => void | (() => void)) => effect(),
  };
});

vi.mock("next/navigation", () => ({
  useSearchParams: () =>
    new URLSearchParams({
      cliCallback: "http://127.0.0.1:43123/callback",
      cliNonce: "nonce-123",
      next: navigationState.next,
    }),
}));

vi.mock("@/lib/hooks/use-auth", () => ({
  useAuthUser: () => ({
    user: {
      id: "user-1",
      email: "user@example.com",
      name: "User",
      role: "user",
      isActive: true,
    },
    isLoading: false,
    isAuthDisabled: false,
  }),
}));

vi.mock("@/lib/auth/cli-handoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/cli-handoff")>();
  return {
    ...actual,
    completeCliBrowserHandoff: completeCliBrowserHandoffMock,
  };
});

afterEach(() => {
  completeCliBrowserHandoffMock.mockClear();
  navigationState.next = "/workspace";
});

describe("LoginPage", () => {
  it("shows CLI handoff completion UI without a password form", () => {
    const html = renderToStaticMarkup(<LoginPage />);
    expect(html).toContain("完成 CLI 登录");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("/api/auth/login");
    expect(completeCliBrowserHandoffMock).not.toHaveBeenCalled();
  });
});

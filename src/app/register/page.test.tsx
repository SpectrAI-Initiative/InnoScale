import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import RegisterPage from "./page";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (effect: () => void | (() => void)) => effect(),
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () =>
    new URLSearchParams({
      cliCallback: "http://127.0.0.1:43123/callback",
      cliNonce: "nonce-123",
      next: "/workspace",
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
    isAuthDisabled: false,
  }),
}));

vi.mock("@/lib/auth/cli-handoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/cli-handoff")>();
  return {
    ...actual,
    completeCliBrowserHandoff: vi.fn(),
  };
});

describe("RegisterPage", () => {
  it("shows CLI handoff UI without a password registration form", () => {
    const html = renderToStaticMarkup(<RegisterPage />);
    expect(html).toContain("完成 CLI 登录");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("/api/auth/register");
  });
});

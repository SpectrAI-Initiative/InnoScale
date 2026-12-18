import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  consume: vi.fn(),
  resolve: vi.fn(),
  createSession: vi.fn(),
  exchange: vi.fn(),
}));
vi.mock("./repository", () => ({ oidcRepository: { consume: fakes.consume, resolve: fakes.resolve } }));
vi.mock("../session-store", () => ({ createAuthSession: fakes.createSession }));
vi.mock("./protocol", async (importOriginal) => ({
  ...await importOriginal<typeof import("./protocol")>(),
  exchange: fakes.exchange,
}));

import { callbackOidcExchange } from "./browser";

describe("merged OIDC callback behavior", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AUTH_MODE", "local");
    vi.stubEnv("PUBLIC_APP_HOSTNAME", "innoscale.example");
    vi.stubEnv("AUTH_SECRET", "local-test-secret-with-at-least-32-characters");
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    vi.stubEnv("AUTH_OIDC_ISSUER", "https://innoscale.example/auth/realms/innoscale");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "test-client");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", "https://innoscale.example/api/auth/oidc/callback");
    vi.stubEnv("AUTH_OIDC_ALLOW_HTTP", "false");
    vi.stubEnv("AUTH_COOKIE_SECURE", "true");
    for (const key of ["AUTHORIZE", "TOKEN", "JWKS", "USERINFO"]) vi.stubEnv(`AUTH_OIDC_${key}_URL`, "");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("breaks iframe errors out to the top page and clears the HTTPS binding cookie", async () => {
    const result = await callbackOidcExchange({ searchParams: new URLSearchParams(), binding: null, iframe: true });
    expect(result.kind).toBe("html");
    if (result.kind === "html") {
      expect(result.body).toContain("window.top.location.replace");
      expect(result.body).toContain("/login?oidc_error=1");
      expect(result.body).not.toContain("Invalid callback");
    }
    expect(result.cookies).toContainEqual(expect.objectContaining({
      name: "INNOSCALE_oidc_binding", value: "",
      options: expect.objectContaining({ sameSite: "none", secure: true, maxAge: 0 }),
    }));
    expect(console.error).toHaveBeenCalledWith("[oidc:callback]", "Invalid callback");
    expect(fakes.createSession).not.toHaveBeenCalled();
  });

  it("keeps a normal redirect for a top-level callback failure", async () => {
    const result = await callbackOidcExchange({ searchParams: new URLSearchParams(), binding: null, iframe: false });
    expect(result).toMatchObject({ kind: "redirect", location: "/login?oidc_error=1" });
    expect(fakes.createSession).not.toHaveBeenCalled();
  });

  it("shows a recoverable conflict instead of silently reopening the guest home", async () => {
    fakes.consume.mockResolvedValue({ nonce: "nonce", verifier: "verifier", returnTo: "/enter", expiresAt: Date.now() + 60_000 });
    fakes.exchange.mockResolvedValue({ subject: "local" });
    fakes.resolve.mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "OIDC_IDENTITY_CONFLICT" }));
    const result = await callbackOidcExchange({ searchParams: new URLSearchParams({ state: "state", code: "code" }), binding: "binding", iframe: true });
    expect(result.kind === "html" && result.body).toContain("/login?oidc_error=identity_conflict");
    expect(fakes.createSession).not.toHaveBeenCalled();
  });

  it("continues nickname onboarding after a valid Keycloak exchange", async () => {
    fakes.consume.mockResolvedValue({ nonce: "nonce", verifier: "verifier", returnTo: "/enter", expiresAt: Date.now() + 60_000 });
    fakes.exchange.mockResolvedValue({ issuer: "https://innoscale.example/auth/realms/innoscale", subject: "subject-1", email: "test@example.invalid", emailVerified: true, name: "Provider Name" });
    fakes.resolve.mockResolvedValue({ id: "existing-user", role: "user", needsNickname: true });
    fakes.createSession.mockResolvedValue({ token: "local-test-session", expiresAt: "2099-01-01T00:00:00.000Z" });
    const result = await callbackOidcExchange({ searchParams: new URLSearchParams({ state: "state", code: "code" }), binding: "binding", iframe: false });
    expect(fakes.resolve).toHaveBeenCalledWith(expect.objectContaining({ name: "", subject: "subject-1" }));
    expect(fakes.createSession).toHaveBeenCalledWith("existing-user");
    expect(result.kind).toBe("redirect");
    if (result.kind === "redirect") expect(result.location).toContain("register=complete");
    expect(result.cookies.some((cookie) => cookie.name === "INNOSCALE_session")).toBe(true);
  });

  it("retains Lax non-Secure binding cookies for explicitly enabled local HTTP", async () => {
    vi.stubEnv("AUTH_OIDC_ISSUER", "http://127.0.0.1:3000/auth/realms/innoscale");
    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", "http://127.0.0.1:3000/api/auth/oidc/callback");
    vi.stubEnv("AUTH_OIDC_ALLOW_HTTP", "true");
    vi.stubEnv("PUBLIC_APP_HOSTNAME", "");
    vi.stubEnv("CONTROL_PLANE_ENV", "local");
    vi.stubEnv("AUTH_COOKIE_SECURE", "false");
    const result = await callbackOidcExchange({ searchParams: new URLSearchParams(), binding: null, iframe: false });
    expect(result.cookies[0].options).toMatchObject({ sameSite: "lax", secure: false, maxAge: 0 });
  });
});

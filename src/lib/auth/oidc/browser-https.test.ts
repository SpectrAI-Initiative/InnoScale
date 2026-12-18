import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// HTTPS behaviour ported from main 3c6964fd (src/lib/auth/oidc/http.ts there).
const state = vi.hoisted(() => ({ redirectUri: "https://innoscale.cn/api/auth/oidc/callback" as string | null }));

vi.mock("./config", () => ({
  getOidcConfig: () => (state.redirectUri ? { redirectUri: state.redirectUri } : null),
  isKeycloakMode: () => true,
}));
vi.mock("../mode", () => ({ isAuthDisabled: () => false }));
vi.mock("./protocol", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol")>()),
  resolveMetadata: async () => ({}),
  authorizationUrl: () => "https://innoscale.cn/auth/realms/innoscale/protocol/openid-connect/auth",
}));
vi.mock("./repository", () => ({
  oidcRepository: { save: async () => undefined, consume: async () => null },
}));

import { OIDC_COOKIE } from "./protocol";
import { callbackOidcExchange, startOidcExchange } from "./browser";

const bindingCookie = (cookies: Array<{ name: string; options: { sameSite: string; secure: boolean } }>) =>
  cookies.find((cookie) => cookie.name === OIDC_COOKIE)!.options;

describe("OIDC binding cookie", () => {
  const secret = process.env.AUTH_SECRET;
  beforeEach(() => {
    process.env.AUTH_SECRET = "x".repeat(40);
  });
  afterEach(() => {
    process.env.AUTH_SECRET = secret;
  });

  it("is SameSite=None; Secure over HTTPS so the iframe login survives the Keycloak redirects", async () => {
    state.redirectUri = "https://innoscale.cn/api/auth/oidc/callback";
    const result = await startOidcExchange(new URLSearchParams());
    expect(result.kind).toBe("redirect");
    expect(bindingCookie(result.cookies)).toMatchObject({ sameSite: "none", secure: true });
  });

  it("stays SameSite=Lax without Secure on local HTTP", async () => {
    state.redirectUri = "http://127.0.0.1:3000/api/auth/oidc/callback";
    const result = await startOidcExchange(new URLSearchParams());
    expect(bindingCookie(result.cookies)).toMatchObject({ sameSite: "lax", secure: false });
  });
});

describe("starting a login from the homepage dialog", () => {
  const secret = process.env.AUTH_SECRET;
  const embedded = new URLSearchParams({ next: "/login?embedded=1&next=%2Fenter" });
  beforeEach(() => {
    process.env.AUTH_SECRET = "x".repeat(40);
  });
  afterEach(() => {
    process.env.AUTH_SECRET = secret;
  });

  it("stays in the dialog when the login page is on this site's origin", async () => {
    state.redirectUri = "https://innoscale.cn/api/auth/oidc/callback";
    const result = await startOidcExchange(embedded);
    expect(result).toMatchObject({ kind: "redirect", location: expect.stringContaining("https://innoscale.cn/auth/") });
  });

  it("sends the whole window to a login page on another origin, which refuses to be framed", async () => {
    state.redirectUri = "http://pre.innoscale.cn/api/auth/oidc/callback";
    const result = await startOidcExchange(embedded);
    expect(result.kind).toBe("html");
    if (result.kind !== "html") return;
    expect(result.body).toContain('window.top.location.replace("https://innoscale.cn/auth/realms/innoscale/protocol/openid-connect/auth")');
    expect(result.contentSecurityPolicy).toMatch(/frame-ancestors 'self'/);
    // The binding cookie still has to be set, or the callback cannot consume the transaction.
    expect(bindingCookie(result.cookies)).toMatchObject({ sameSite: "lax", secure: false });
  });

  it("redirects as before when the login was not started from the dialog", async () => {
    state.redirectUri = "http://pre.innoscale.cn/api/auth/oidc/callback";
    expect((await startOidcExchange(new URLSearchParams({ next: "/enter" }))).kind).toBe("redirect");
  });
});

describe("a failed callback", () => {
  const failing = (iframe: boolean) =>
    callbackOidcExchange({ searchParams: new URLSearchParams("state=s&code=c"), binding: "b", iframe });

  it("breaks out of the homepage iframe instead of nesting a second login card", async () => {
    state.redirectUri = "https://innoscale.cn/api/auth/oidc/callback";
    const result = await failing(true);
    expect(result.kind).toBe("html");
    if (result.kind !== "html") return;
    expect(result.body).toContain('window.top.location.replace("/login?oidc_error=1")');
    expect(result.contentSecurityPolicy).toMatch(/frame-ancestors 'self'/);
    expect(result.body).not.toMatch(/code|state=/);
    // The binding cookie is cleared with the same attributes it was set with.
    expect(bindingCookie(result.cookies)).toMatchObject({ sameSite: "none", secure: true });
  });

  it("redirects to the login page outside an iframe", async () => {
    const result = await failing(false);
    expect(result).toMatchObject({ kind: "redirect", location: "/login?oidc_error=1" });
  });
});

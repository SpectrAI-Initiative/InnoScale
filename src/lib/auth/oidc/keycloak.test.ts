import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { isKeycloakMode, keycloakLogoutUrl } from "./config";
import { keycloakNavigation } from "./navigation";

afterEach(() => vi.unstubAllEnvs());

describe("Keycloak mode", () => {
  it("defaults to keycloak when OIDC is enabled and provider is omitted", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "");
    expect(isKeycloakMode()).toBe(true);
  });

  it("rejects the legacy optional-oidc provider mode", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "oidc");
    expect(isKeycloakMode()).toBe(false);
    expect(keycloakLogoutUrl()).toBeNull();
  });

  it("builds logout only from trusted server configuration", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    vi.stubEnv("AUTH_OIDC_ISSUER", "http://localhost:8280/realms/innoscale");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "innoscale-local");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", "http://localhost:3200/api/auth/oidc/callback");
    vi.stubEnv("AUTH_OIDC_ALLOW_HTTP", "true");
    expect(isKeycloakMode()).toBe(true);
    const url = new URL(keycloakLogoutUrl()!);
    expect(url.pathname).toBe("/realms/innoscale/protocol/openid-connect/logout");
    expect(url.searchParams.get("post_logout_redirect_uri")).toBe("http://localhost:3200/login");
    expect(url.searchParams.has("client_secret")).toBe(false);
  });

  it("keeps same-origin /auth issuer for browser logout", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    vi.stubEnv("AUTH_OIDC_ISSUER", "http://127.0.0.1:3000/auth/realms/innoscale");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "innoscale-daily");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", "http://127.0.0.1:3000/api/auth/oidc/callback");
    vi.stubEnv("AUTH_OIDC_ALLOW_HTTP", "true");
    vi.stubEnv(
      "AUTH_OIDC_AUTHORIZE_URL",
      "http://127.0.0.1:3000/auth/realms/innoscale/protocol/openid-connect/auth",
    );
    vi.stubEnv(
      "AUTH_OIDC_TOKEN_URL",
      "http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/token",
    );
    vi.stubEnv(
      "AUTH_OIDC_JWKS_URL",
      "http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/certs",
    );
    const url = new URL(keycloakLogoutUrl()!);
    expect(url.origin).toBe("http://127.0.0.1:3000");
    expect(url.pathname).toBe("/auth/realms/innoscale/protocol/openid-connect/logout");
  });
});

describe("server-side managed navigation", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_OIDC_ISSUER", "http://localhost:8280/realms/innoscale");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "local");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", "http://localhost:3200/api/auth/oidc/callback");
    vi.stubEnv("AUTH_OIDC_ALLOW_HTTP", "true");
  });

  it("routes registration without changing the frontend", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    const r = keycloakNavigation(new NextRequest("http://localhost/register?next=/workspace"));
    expect(r?.headers.get("location")).toBe(
      "http://localhost:3200/api/auth/oidc/start?next=%2Fworkspace&action=register",
    );
  });

  it("does not loop failed callbacks back into the provider", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    expect(keycloakNavigation(new NextRequest("http://localhost/login?oidc_error=1"))).toBeNull();
    expect(keycloakNavigation(new NextRequest("http://localhost/login?oidc_unavailable=1"))).toBeNull();
  });

  it("sends configuration failures to the login recovery page", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    vi.stubEnv("AUTH_OIDC_ISSUER", "");
    const response = keycloakNavigation(new NextRequest("http://localhost/login"));
    expect(response?.status).toBe(307);
    expect(response?.headers.get("location")).toBe("http://localhost/login?oidc_unavailable=1");
  });

  it("does not host login when OIDC is disabled", () => {
    vi.stubEnv("AUTH_OIDC_ENABLED", "false");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    expect(keycloakNavigation(new NextRequest("http://localhost/login"))).toBeNull();
  });
});

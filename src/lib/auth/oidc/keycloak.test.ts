import { afterEach, describe, expect, it, vi } from "vitest";
import { isKeycloakMode, keycloakLogoutUrl } from "./config";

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
    vi.stubEnv("CONTROL_PLANE_ENV", "daily");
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
    vi.stubEnv("CONTROL_PLANE_ENV", "daily");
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

  it.each(["pre", "pre2", "pre3"])("uses the %s origin for logout with a shared issuer", (plane) => {
    const origin = `https://${plane}.innoscale.cn`;
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    vi.stubEnv("CONTROL_PLANE_ENV", plane);
    vi.stubEnv("AUTH_OIDC_ISSUER", "https://innoscale.cn/auth/realms/innoscale");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "innoscale-prod");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", `${origin}/api/auth/oidc/callback`);
    vi.stubEnv(
      "AUTH_OIDC_AUTHORIZE_URL",
      `${origin}/auth/realms/innoscale/protocol/openid-connect/auth`,
    );
    vi.stubEnv(
      "AUTH_OIDC_TOKEN_URL",
      "http://172.17.16.3:8280/realms/innoscale/protocol/openid-connect/token",
    );
    vi.stubEnv(
      "AUTH_OIDC_JWKS_URL",
      "http://172.17.16.3:8280/realms/innoscale/protocol/openid-connect/certs",
    );
    vi.stubEnv("AUTH_OIDC_ALLOW_HTTP", "true");
    const url = new URL(keycloakLogoutUrl()!);
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe("/auth/realms/innoscale/protocol/openid-connect/logout");
    expect(url.searchParams.get("state")).toBe("innoscale-signed-out");
    // Not registered on innoscale-prod yet — omit to avoid 无效的跳转链接.
    expect(url.searchParams.get("post_logout_redirect_uri")).toBeNull();
  });
});

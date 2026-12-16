import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertOidcCallbackMatchesControlPlane,
  expectedOidcCallbackHostname,
  getOidcConfig,
} from "./config";

afterEach(() => vi.unstubAllEnvs());

describe("expectedOidcCallbackHostname", () => {
  it("maps daily/local to loopback and prod/pre* to their public hosts", () => {
    expect(expectedOidcCallbackHostname("daily")).toBe("loopback");
    expect(expectedOidcCallbackHostname("local")).toBe("loopback");
    expect(expectedOidcCallbackHostname("prod")).toBe("innoscale.cn");
    expect(expectedOidcCallbackHostname("pre")).toBe("pre.innoscale.cn");
    expect(expectedOidcCallbackHostname("pre2")).toBe("pre2.innoscale.cn");
    expect(expectedOidcCallbackHostname("pre3")).toBe("pre3.innoscale.cn");
    expect(expectedOidcCallbackHostname("staging")).toBeNull();
  });
});

describe("assertOidcCallbackMatchesControlPlane", () => {
  it("accepts loopback callbacks on daily", () => {
    expect(() =>
      assertOidcCallbackMatchesControlPlane("http://127.0.0.1:3000/api/auth/oidc/callback", {
        CONTROL_PLANE_ENV: "daily",
      }),
    ).not.toThrow();
  });

  it("rejects a production callback on pre", () => {
    expect(() =>
      assertOidcCallbackMatchesControlPlane("https://innoscale.cn/api/auth/oidc/callback", {
        CONTROL_PLANE_ENV: "pre",
      }),
    ).toThrow(/pre\.innoscale\.cn/);
  });

  it("rejects pre callback when CONTROL_PLANE_ENV is pre2", () => {
    expect(() =>
      assertOidcCallbackMatchesControlPlane("https://pre.innoscale.cn/api/auth/oidc/callback", {
        CONTROL_PLANE_ENV: "pre2",
      }),
    ).toThrow(/pre2\.innoscale\.cn/);
  });

  it("accepts pre2 callback for pre2", () => {
    expect(() =>
      assertOidcCallbackMatchesControlPlane("https://pre2.innoscale.cn/api/auth/oidc/callback", {
        CONTROL_PLANE_ENV: "pre2",
      }),
    ).not.toThrow();
  });

  it("honors PUBLIC_APP_HOSTNAME override", () => {
    expect(() =>
      assertOidcCallbackMatchesControlPlane("https://custom.example/api/auth/oidc/callback", {
        CONTROL_PLANE_ENV: "pre9",
        PUBLIC_APP_HOSTNAME: "custom.example",
      }),
    ).not.toThrow();
  });
});

describe("getOidcConfig callback isolation", () => {
  function stubOidc(redirect: string, plane: string) {
    vi.stubEnv("AUTH_OIDC_ENABLED", "true");
    vi.stubEnv("AUTH_OIDC_PROVIDER", "keycloak");
    vi.stubEnv("AUTH_OIDC_ISSUER", "https://innoscale.cn/auth/realms/innoscale");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "innoscale-prod");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", redirect);
    vi.stubEnv("AUTH_OIDC_ALLOW_HTTP", "true");
    vi.stubEnv("AUTH_OIDC_AUTHORIZE_URL", "https://innoscale.cn/auth/realms/innoscale/protocol/openid-connect/auth");
    vi.stubEnv("AUTH_OIDC_TOKEN_URL", "http://172.17.16.3:8280/realms/innoscale/protocol/openid-connect/token");
    vi.stubEnv("AUTH_OIDC_JWKS_URL", "http://172.17.16.3:8280/realms/innoscale/protocol/openid-connect/certs");
    vi.stubEnv("CONTROL_PLANE_ENV", plane);
  }

  it("loads pre config when redirect matches pre", () => {
    stubOidc("https://pre.innoscale.cn/api/auth/oidc/callback", "pre");
    expect(getOidcConfig()?.redirectUri).toBe("https://pre.innoscale.cn/api/auth/oidc/callback");
  });

  it.each([
    ["pre2", "pre3"],
    ["pre3", "pre2"],
  ])("loads %s's own callback and rejects a callback from %s", (plane, other) => {
    const callback = `https://${plane}.innoscale.cn/api/auth/oidc/callback`;
    stubOidc(callback, plane);
    expect(getOidcConfig()?.redirectUri).toBe(callback);

    vi.stubEnv("AUTH_OIDC_REDIRECT_URI", `https://${other}.innoscale.cn/api/auth/oidc/callback`);
    expect(() => getOidcConfig()).toThrow(`host must be ${plane}.innoscale.cn`);
  });

  it("refuses pre env pointed at the production callback", () => {
    stubOidc("https://innoscale.cn/api/auth/oidc/callback", "pre");
    expect(() => getOidcConfig()).toThrow(/pre\.innoscale\.cn/);
  });
});

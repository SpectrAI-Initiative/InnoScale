/**
 * Legacy name kept for smoke scripts. Browser logout confirmation uses
 * sessionStorage `innoscale:oneid-logout` (same-origin) and/or
 * `state=innoscale-signed-out` on the Keycloak logout URL (cross-origin pre*).
 */
export const KEYCLOAK_LOGOUT_COOKIE = "INNOSCALE_keycloak_logout";

export const PROD_APP_HOSTNAME = "innoscale.cn";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  allowHttp: boolean;
  scope: string;
  requireNonce: boolean;
  requireEmailVerified: boolean;
  endpoints: { authorization: string; token: string; jwks: string; userinfo: string } | null;
}

/**
 * Public app hostname that AUTH_OIDC_REDIRECT_URI must use for this control
 * plane. `daily`/`local` → loopback; `prod` → innoscale.cn; `pre`/`pre2`/… →
 * matching pre*.innoscale.cn. Returns null when the plane is unrecognized
 * (caller may still set PUBLIC_APP_HOSTNAME).
 */
export function expectedOidcCallbackHostname(
  controlPlaneEnv: string,
): "loopback" | string | null {
  const plane = controlPlaneEnv.trim();
  if (plane === "daily" || plane === "local") return "loopback";
  if (plane === "prod") return PROD_APP_HOSTNAME;
  if (/^pre([0-9]+)?$/.test(plane)) return `${plane}.innoscale.cn`;
  return null;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/**
 * Keep OIDC callbacks on the stack that issued them: local↔local, pre↔pre
 * (including pre2/pre3…), prod↔prod. Mis-pointing a pre callback at
 * innoscale.cn silently drops the user onto production after login.
 */
export function assertOidcCallbackMatchesControlPlane(
  redirectUri: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): void {
  const redirect = new URL(redirectUri);
  const plane = (env.CONTROL_PLANE_ENV?.trim() || "prod");
  const override = env.PUBLIC_APP_HOSTNAME?.trim().toLowerCase();
  const host = redirect.hostname.toLowerCase();

  if (override) {
    if (host !== override) {
      throw new Error(
        `AUTH_OIDC_REDIRECT_URI host must be ${override} (PUBLIC_APP_HOSTNAME) for CONTROL_PLANE_ENV=${plane}, got ${host}`,
      );
    }
    return;
  }

  const expected = expectedOidcCallbackHostname(plane);
  if (expected === "loopback") {
    if (!isLoopbackHostname(host)) {
      throw new Error(
        `AUTH_OIDC_REDIRECT_URI must be loopback for CONTROL_PLANE_ENV=${plane}, got ${host}`,
      );
    }
    return;
  }
  if (expected) {
    if (host !== expected) {
      throw new Error(
        `AUTH_OIDC_REDIRECT_URI host must be ${expected} for CONTROL_PLANE_ENV=${plane}, got ${host}`,
      );
    }
    return;
  }
  // Unknown plane: still refuse the classic mix-up (non-prod plane → prod host).
  if (plane !== "prod" && host === PROD_APP_HOSTNAME) {
    throw new Error(
      `AUTH_OIDC_REDIRECT_URI must not use ${PROD_APP_HOSTNAME} when CONTROL_PLANE_ENV=${plane}`,
    );
  }
}

export function validateEndpoint(value: string, allowHttp: boolean): URL {
  const url = new URL(value);
  if (url.username || url.password || url.hash ||
      (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:"))) {
    throw new Error(
      "OIDC endpoints require HTTPS (set AUTH_OIDC_ALLOW_HTTP=true only for temporary HTTP issuers)",
    );
  }
  return url;
}

// Explicit authorize, token and jwks URLs skip discovery. Leave all three unset
// when the issuer publishes a discovery document.
function readEndpoints(allowHttp: boolean): OidcConfig["endpoints"] {
  const raw = [process.env.AUTH_OIDC_AUTHORIZE_URL, process.env.AUTH_OIDC_TOKEN_URL,
    process.env.AUTH_OIDC_JWKS_URL].map((value) => value?.trim() ?? "");
  const set = raw.filter(Boolean).length;
  if (set === 0) return null;
  if (set !== raw.length) throw new Error("Setting one AUTH_OIDC_*_URL requires authorize, token and jwks");
  const [authorization, token, jwks] = raw;
  for (const value of raw) validateEndpoint(value, allowHttp);
  const userinfo = process.env.AUTH_OIDC_USERINFO_URL?.trim() ?? "";
  if (userinfo) validateEndpoint(userinfo, allowHttp);
  return { authorization, token, jwks, userinfo };
}

const flag = (name: string, fallback: boolean) => {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") return fallback;
  if (value !== "true" && value !== "false") throw new Error(`${name} must be true or false`);
  return value === "true";
};

export function getOidcConfig(): OidcConfig | null {
  if (process.env.AUTH_OIDC_ENABLED !== "true") return null;
  const required = (name: string) => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  const allowHttp = process.env.AUTH_OIDC_ALLOW_HTTP === "true";
  const config = {
    issuer: required("AUTH_OIDC_ISSUER"),
    clientId: required("AUTH_OIDC_CLIENT_ID"),
    clientSecret: required("AUTH_OIDC_CLIENT_SECRET"),
    redirectUri: required("AUTH_OIDC_REDIRECT_URI"),
    allowHttp,
    scope: process.env.AUTH_OIDC_SCOPE?.trim() || "openid",
    requireNonce: flag("AUTH_OIDC_REQUIRE_NONCE", true),
    requireEmailVerified: flag("AUTH_OIDC_REQUIRE_EMAIL_VERIFIED", true),
  };
  const issuer = validateEndpoint(config.issuer, allowHttp);
  const redirect = validateEndpoint(config.redirectUri, allowHttp);
  const endpoints = readEndpoints(allowHttp);
  if (redirect.protocol === "https:" && process.env.AUTH_COOKIE_SECURE === "false") {
    throw new Error("HTTPS OIDC requires secure application session cookies");
  }
  if (issuer.search || issuer.hash || redirect.search || redirect.hash ||
      redirect.pathname !== "/api/auth/oidc/callback") {
    throw new Error("Invalid OIDC issuer or callback URL");
  }
  assertOidcCallbackMatchesControlPlane(config.redirectUri);
  return { ...config, endpoints };
}

/**
 * Managed identity: credentials live in Keycloak. Default provider is keycloak
 * whenever OIDC is enabled; legacy AUTH_OIDC_PROVIDER=oidc (optional button +
 * local passwords) is no longer a supported product mode.
 */
export function isKeycloakMode(): boolean {
  if (process.env.AUTH_OIDC_ENABLED !== "true") return false;
  const provider = (process.env.AUTH_OIDC_PROVIDER || "keycloak").trim().toLowerCase();
  return provider === "keycloak";
}

/**
 * Browser-facing Keycloak realm base for logout / authorize.
 * Prefer AUTH_OIDC_AUTHORIZE_URL so pre* can keep logout on the same origin as
 * the SPA (/auth proxy) while AUTH_OIDC_ISSUER stays the token `iss`
 * (https://innoscale.cn/auth/realms/...).
 */
export function keycloakBrowserRealmBase(config: OidcConfig): string {
  const authorize = config.endpoints?.authorization?.trim();
  if (authorize) {
    return authorize.replace(/\/protocol\/openid-connect\/auth\/?$/, "");
  }
  return config.issuer.replace(/\/$/, "");
}

export function keycloakLogoutUrl(): string | null {
  if (!isKeycloakMode()) return null;
  const config = getOidcConfig();
  if (!config) return null;
  const url = new URL(`${keycloakBrowserRealmBase(config)}/protocol/openid-connect/logout`);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("state", "innoscale-signed-out");
  const postLogout = `${new URL(config.redirectUri).origin}/login`;
  // Prod client `innoscale-prod` only whitelists innoscale.cn post-logout URIs.
  // Pre*/parallel stacks share that client: sending pre*.innoscale.cn/login yields
  // Keycloak "无效的跳转链接". Omit the param; theme auto-confirms, then the pre
  // /auth nginx layer (or theme) returns the browser to same-origin /login.
  const issuerHost = new URL(config.issuer).hostname.toLowerCase();
  const postHost = new URL(postLogout).hostname.toLowerCase();
  if (postHost === issuerHost || isLoopbackHostname(postHost)) {
    url.searchParams.set("post_logout_redirect_uri", postLogout);
  }
  return url.toString();
}

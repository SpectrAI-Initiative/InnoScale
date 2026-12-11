import { parseCliHandoffParams, resolveSafeRedirectPath } from "../cli-handoff";
import { isAuthDisabled } from "../mode";
import { resolveRoleAwareRedirectPath } from "../redirect-policy";
import type { CookieOptions } from "../session-cookies";
import { sessionCookieSet } from "../session-cookies";
import { createAuthSession } from "../session-store";
import { getOidcConfig, isKeycloakMode } from "./config";
import {
  authorizationUrl,
  digest,
  exchange,
  OIDC_COOKIE,
  randomValue,
  resolveMetadata,
  TRANSACTION_SECONDS,
} from "./protocol";
import { oidcRepository } from "./repository";
import { ACCOUNT_EMAIL_PATTERN } from "./start-url";

export interface OutboundCookie {
  name: string;
  value: string;
  options: CookieOptions;
}

export type OidcResult =
  | { kind: "redirect"; location: string; cookies: OutboundCookie[] }
  | {
      kind: "html";
      body: string;
      contentType: string;
      contentSecurityPolicy: string;
      cookies: OutboundCookie[];
    };

function oidcCookie(value: string, secure: boolean, maxAge: number): OutboundCookie {
  return {
    name: OIDC_COOKIE,
    value,
    options: {
      httpOnly: true,
      // Homepage login runs inside a same-origin iframe. Over HTTPS a Lax
      // binding cookie can be dropped across the Keycloak redirect chain;
      // None+Secure keeps the callback able to consume the transaction.
      // Local HTTP stays Lax (None requires Secure). Ported from main 3c6964fd.
      sameSite: secure ? "none" : "lax",
      path: "/api/auth/oidc",
      secure,
      maxAge,
    },
  };
}

function unavailable(): OidcResult {
  return { kind: "redirect", location: "/login?oidc_unavailable=1", cookies: [] };
}

/**
 * A failure inside the homepage login dialog (an iframe) must break out of it;
 * otherwise the login card renders a second login card nested in it.
 */
function oidcErrorResult(iframe: boolean): OidcResult {
  if (!iframe) return { kind: "redirect", location: "/login?oidc_error=1", cookies: [] };
  const nonce = randomValue();
  return {
    kind: "html",
    body: `<!doctype html><meta charset="utf-8"><script nonce="${nonce}">try { window.top.location.replace("/?account=login"); } catch { location.replace("/login?oidc_error=1"); }</script>`,
    contentType: "text/html; charset=utf-8",
    contentSecurityPolicy: `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'self'`,
    cookies: [],
  };
}

/**
 * Starts the authorization-code flow. Failures go back to the login page:
 * the entry point is a link, not a JSON API.
 */
export async function startOidcExchange(searchParams: URLSearchParams): Promise<OidcResult> {
  try {
    const config = getOidcConfig();
    if (!config || isAuthDisabled()) return unavailable();
    if (!process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32) {
      throw new Error("Strong AUTH_SECRET required");
    }
    const metadata = await resolveMetadata(config);
    const state = randomValue();
    const binding = randomValue();
    const tx = {
      stateHash: digest(state),
      bindingHash: digest(binding),
      nonce: randomValue(),
      verifier: randomValue(),
      returnTo: resolveSafeRedirectPath(searchParams.get("next"), "/"),
      expiresAt: Date.now() + TRANSACTION_SECONDS * 1000,
    };
    await oidcRepository.save(tx);
    const target = new URL(authorizationUrl(config, metadata, state, tx));
    const email = searchParams.get("email")?.trim();
    if (email && email.length <= 320 && ACCOUNT_EMAIL_PATTERN.test(email)) {
      target.searchParams.set("login_hint", email);
    }
    if (isKeycloakMode() && searchParams.get("action") === "register") {
      target.pathname = target.pathname.replace(/\/auth$/, "/registrations");
    }
    const cookies = [oidcCookie(binding, config.redirectUri.startsWith("https:"), TRANSACTION_SECONDS)];
    if (isEmbeddedLogin(tx.returnTo) && new URL(config.redirectUri).origin !== target.origin) {
      return topLevelRedirect(target.toString(), cookies);
    }
    return { kind: "redirect", location: target.toString(), cookies };
  } catch {
    return unavailable();
  }
}

/** The homepage login dialog frames /login?embedded=1, which starts here. */
function isEmbeddedLogin(returnTo: string): boolean {
  const destination = new URL(returnTo, "http://app.invalid");
  return destination.pathname === "/login" && destination.searchParams.get("embedded") === "1";
}

/**
 * The login dialog frames the identity provider's page, which works only when
 * that page is served from this site's origin (same-origin /auth). A provider
 * on another origin refuses to be framed (Keycloak sends frame-ancestors
 * 'self'), and the dialog would show a blocked frame: pre.innoscale.cn signs in
 * against https://innoscale.cn/auth. Then the whole window goes to the login
 * page instead; the callback finishes in the top-level page as usual.
 */
function topLevelRedirect(location: string, cookies: OidcResult["cookies"]): OidcResult {
  const nonce = randomValue();
  const target = JSON.stringify(location).replace(/</g, "\\u003c");
  return {
    kind: "html",
    body: `<!doctype html><meta charset="utf-8"><script nonce="${nonce}">try { window.top.location.replace(${target}); } catch { location.replace(${target}); }</script>`,
    contentType: "text/html; charset=utf-8",
    contentSecurityPolicy: `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'self'`,
    cookies,
  };
}

function loginCompletion(
  returnTo: string,
  role: "admin" | "user",
  origin: string,
  iframe: boolean,
  needsNickname: boolean,
): OidcResult {
  const destination = new URL(resolveRoleAwareRedirectPath(returnTo, role, "/"), origin);
  const embedded = destination.pathname === "/login" && destination.searchParams.get("embedded") === "1";
  let next = embedded
    ? resolveRoleAwareRedirectPath(destination.searchParams.get("next"), role, "/enter")
    : destination.pathname + destination.search + destination.hash;
  if (needsNickname && !parseCliHandoffParams(destination.searchParams)) {
    const params = new URLSearchParams({ register: "complete", next });
    next = `/enter?${params}`;
  }
  if (!embedded && !iframe) {
    return { kind: "redirect", location: new URL(next, origin).toString(), cookies: [] };
  }

  // Email action links also run inside the homepage's dialog. Finish in
  // the top-level page even if the original auth request was not embedded.
  const nonce = randomValue();
  const target = JSON.stringify(next).replace(/</g, "\\u003c");
  return {
    kind: "html",
    body: `<!doctype html><meta charset="utf-8"><script nonce="${nonce}">try { window.top.location.replace(${target}); } catch { location.replace(${target}); }</script>`,
    contentType: "text/html; charset=utf-8",
    contentSecurityPolicy: `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors ${loopbackFrameAncestors(origin)}`,
    cookies: [],
  };
}

/** localhost and 127.0.0.1 are different origins. The login card is framed by
 *  whichever one the visitor opened, while the callback is registered on the
 *  other. Both have to be allowed or the card shows a refused connection. */
export function loopbackFrameAncestors(origin: string): string {
  const ancestors = ["'self'"];
  const url = new URL(origin);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
    const port = url.port ? `:${url.port}` : "";
    ancestors.push(`${url.protocol}//127.0.0.1${port}`, `${url.protocol}//localhost${port}`);
  }
  return ancestors.join(" ");
}

export async function callbackOidcExchange(input: {
  searchParams: URLSearchParams;
  binding: string | null;
  iframe: boolean;
}): Promise<OidcResult> {
  let result: OidcResult;
  let secure = true;
  try {
    const config = getOidcConfig();
    if (!config || isAuthDisabled()) throw new Error("OIDC unavailable");
    secure = config.redirectUri.startsWith("https:");
    const params = input.searchParams;
    const state = params.get("state");
    const binding = input.binding;
    if (!state || !binding || params.getAll("state").length !== 1 || params.getAll("code").length > 1) {
      throw new Error("Invalid callback");
    }
    // Consume before exchanging the code: callbacks are single-use across instances.
    const tx = await oidcRepository.consume(digest(state), digest(binding));
    if (!tx || params.has("error") || !params.get("code")) throw new Error("Invalid or expired login");
    const identity = await exchange(config, params.get("code")!, tx);
    const keycloak = isKeycloakMode();
    const user = await oidcRepository.resolve(keycloak ? { ...identity, name: "" } : identity);
    const session = await createAuthSession(user.id);
    const completion = loginCompletion(
      tx.returnTo,
      user.role,
      new URL(config.redirectUri).origin,
      input.iframe,
      keycloak && user.needsNickname,
    );
    const sessionCookies = sessionCookieSet(session.token, session.expiresAt).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      options: cookie.options,
    }));
    result = { ...completion, cookies: [...sessionCookies, ...completion.cookies] };
  } catch {
    // Fixed public message: never echo tokens, codes, provider errors or account existence.
    result = oidcErrorResult(input.iframe);
  }
  return { ...result, cookies: [...result.cookies, oidcCookie("", secure, 0)] };
}

import { NextRequest, NextResponse } from "next/server";
import { getOidcConfig, isKeycloakMode } from "./config";
import { authorizationUrl, digest, exchange, OIDC_COOKIE, randomValue, resolveMetadata, TRANSACTION_SECONDS } from "./protocol";
import { oidcRepository } from "./repository";
import { attachAuthCookies, createAuthSession } from "../server";
import { isAuthDisabled } from "../mode";
import { resolveRoleAwareRedirectPath } from "../redirect-policy";
import { parseCliHandoffParams, resolveSafeRedirectPath } from "../cli-handoff";
import { ACCOUNT_EMAIL_PATTERN } from "./start-url";

function noCache(response: NextResponse) {
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

// A route handler cannot reconstruct the browser-facing origin behind a proxy:
// Next.js takes the scheme from X-Forwarded-Proto but the host from its own bind
// address, so an absolute redirect here resolves to the container address.
// Relative locations let the browser keep the host it actually used.
function redirectTo(location: string) {
  return noCache(new NextResponse(null, { status: 307, headers: { location } }));
}

export async function startOidc(request: NextRequest) {
  // The entry point is a link, so failures return to the login page instead of JSON.
  const unavailable = () => redirectTo("/login?oidc_unavailable=1");
  try {
    const config = getOidcConfig();
    if (!config || isAuthDisabled()) return unavailable();
    if (!process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32) throw new Error("Strong AUTH_SECRET required");
    const metadata = await resolveMetadata(config);
    const state = randomValue();
    const binding = randomValue();
    const tx = { stateHash: digest(state), bindingHash: digest(binding), nonce: randomValue(), verifier: randomValue(),
      returnTo: resolveSafeRedirectPath(request.nextUrl.searchParams.get("next"), "/"),
      expiresAt: Date.now() + TRANSACTION_SECONDS * 1000 };
    await oidcRepository.save(tx);
    const target = new URL(authorizationUrl(config, metadata, state, tx));
    const email = request.nextUrl.searchParams.get("email")?.trim();
    if (email && email.length <= 320 && ACCOUNT_EMAIL_PATTERN.test(email)) {
      target.searchParams.set("login_hint", email);
    }
    if (isKeycloakMode() && request.nextUrl.searchParams.get("action") === "register") {
      target.pathname = target.pathname.replace(/\/auth$/, "/registrations");
    }
    const response = NextResponse.redirect(target);
    // Homepage login runs inside a same-origin iframe. After HTTPS, Lax binding
    // cookies can be dropped across the Keycloak redirect chain; None+Secure
    // keeps the callback able to consume the transaction. Local HTTP stays Lax.
    const secure = config.redirectUri.startsWith("https:");
    response.cookies.set(OIDC_COOKIE, binding, {
      httpOnly: true,
      sameSite: secure ? "none" : "lax",
      path: "/api/auth/oidc",
      secure,
      maxAge: TRANSACTION_SECONDS,
    });
    return noCache(response);
  } catch {
    return unavailable();
  }
}

function completeBrowserLogin(returnTo: string, role: "admin" | "user", origin: string, iframe: boolean, needsNickname: boolean) {
  const destination = new URL(resolveRoleAwareRedirectPath(returnTo, role, "/"), origin);
  const embedded = destination.pathname === "/login" && destination.searchParams.get("embedded") === "1";
  let next = embedded
    ? resolveRoleAwareRedirectPath(destination.searchParams.get("next"), role, "/enter")
    : destination.pathname + destination.search + destination.hash;
  if (needsNickname && !parseCliHandoffParams(destination.searchParams)) {
    const params = new URLSearchParams({ register: "complete", next });
    next = `/enter?${params}`;
  }
  if (!embedded && !iframe) return NextResponse.redirect(new URL(next, origin));

  // Email action links also run inside the homepage's dialog. Finish in
  // the top-level page even if the original auth request was not embedded.
  const nonce = randomValue();
  const target = JSON.stringify(next).replace(/</g, "\\u003c");
  return new NextResponse(`<!doctype html><meta charset="utf-8"><script nonce="${nonce}">try { window.top.location.replace(${target}); } catch { location.replace(${target}); }</script>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'self'`,
    },
  });
}

export async function callbackOidc(request: NextRequest) {
  let response: NextResponse;
  let secure = true;
  try {
    const config = getOidcConfig();
    if (!config || isAuthDisabled()) throw new Error("OIDC unavailable");
    secure = config.redirectUri.startsWith("https:");
    const params = request.nextUrl.searchParams;
    const state = params.get("state");
    const binding = request.cookies.get(OIDC_COOKIE)?.value;
    if (!state || !binding || params.getAll("state").length !== 1 || params.getAll("code").length > 1) throw new Error("Invalid callback");
    // Consume before exchanging the code: callbacks are single-use across instances.
    const tx = await oidcRepository.consume(digest(state), digest(binding));
    if (!tx || params.has("error") || !params.get("code")) throw new Error("Invalid or expired login");
    const identity = await exchange(config, params.get("code")!, tx);
    const keycloak = isKeycloakMode();
    const user = await oidcRepository.resolve(keycloak ? { ...identity, name: "" } : identity);
    const session = await createAuthSession(user.id);
    response = attachAuthCookies(completeBrowserLogin(tx.returnTo, user.role, new URL(config.redirectUri).origin,
      request.headers.get("sec-fetch-dest") === "iframe", keycloak && user.needsNickname), session);
  } catch {
    // Fixed public message: never echo tokens, codes, provider errors or account existence.
    // Failures inside the homepage dialog must break out; otherwise AuthShell
    // renders a second login card nested in the iframe.
    if (request.headers.get("sec-fetch-dest") === "iframe") {
      const nonce = randomValue();
      response = new NextResponse(
        `<!doctype html><meta charset="utf-8"><script nonce="${nonce}">try { window.top.location.replace("/?account=login"); } catch { location.replace("/login?oidc_error=1"); }</script>`,
        {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'self'`,
          },
        },
      );
    } else {
      response = redirectTo("/login?oidc_error=1");
    }
  }
  response.cookies.set(OIDC_COOKIE, "", {
    httpOnly: true,
    sameSite: secure ? "none" : "lax",
    path: "/api/auth/oidc",
    secure,
    maxAge: 0,
  });
  return noCache(response);
}

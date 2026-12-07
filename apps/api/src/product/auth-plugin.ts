import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { getAuthMode, isAuthDisabled } from "@/lib/auth/mode";
import { getOidcConfig, isKeycloakMode, keycloakLogoutUrl } from "@/lib/auth/oidc/config";
import { callbackOidcExchange, startOidcExchange, type OidcResult } from "@/lib/auth/oidc/browser";
import { OIDC_COOKIE } from "@/lib/auth/oidc/protocol";
import { sessionCookieClear, sessionCookieSet } from "@/lib/auth/session-cookies";
import { refreshAuthSessionExpiry, revokeSessionByToken } from "@/lib/auth/session-store";
import { readSessionTokenFromCookieHeader } from "@/lib/auth/session-token";
import type { AppDeps } from "../deps";
import { clearCookie, redirect, sendError, sendJson, setCookie } from "./http";

export interface AuthPluginOptions {
  authenticate: AppDeps["authenticate"];
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join("; ") : value;
}

function searchParamsOf(request: FastifyRequest): URLSearchParams {
  const query = request.url.includes("?") ? request.url.slice(request.url.indexOf("?") + 1) : "";
  return new URLSearchParams(query);
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const value = part.slice(index + 1).trim();
    if (!value) continue;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

function sendOidc(reply: FastifyReply, result: OidcResult): FastifyReply {
  for (const cookie of result.cookies) {
    if (cookie.value === "" && cookie.options.maxAge === 0) {
      clearCookie(reply, cookie.name, cookie.options);
      continue;
    }
    setCookie(reply, cookie.name, cookie.value, cookie.options);
  }
  if (result.kind === "html") {
    reply.header("Cache-Control", "no-store");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Content-Security-Policy", result.contentSecurityPolicy);
    return reply.code(200).type(result.contentType).send(result.body);
  }
  return redirect(reply, result.location);
}

/** SPA auth routes previously served by the Next app. */
export const authPlugin: FastifyPluginAsync<AuthPluginOptions> = async (app, options) => {
  app.get("/api/auth/me", async (request, reply) => {
    const auth = await options.authenticate(request);
    if (!auth) return sendError(reply, "Unauthorized", 401);

    const refreshed = await refreshAuthSessionExpiry(auth);
    if (refreshed) {
      for (const cookie of sessionCookieSet(refreshed.token, refreshed.expiresAt)) {
        setCookie(reply, cookie.name, cookie.value, cookie.options);
      }
    }

    return sendJson(reply, 200, {
      user: auth.user,
      session: { expiresAt: auth.session.expiresAt },
      authMode: getAuthMode(),
      isAuthDisabled: isAuthDisabled(),
    });
  });

  app.post("/api/auth/logout", async (request, reply) => {
    await revokeSessionByToken(readSessionTokenFromCookieHeader(headerValue(request.headers.cookie)));
    let logoutUrl: string | null = null;
    try {
      logoutUrl = keycloakLogoutUrl();
    } catch {
      /* Always revoke the local session. */
    }
    for (const cookie of sessionCookieClear()) {
      setCookie(reply, cookie.name, cookie.value, cookie.options);
    }
    return sendJson(reply, 200, { success: true, ...(logoutUrl ? { logoutUrl } : {}) });
  });

  app.get("/api/auth/oidc/start", async (request, reply) => {
    return sendOidc(reply, await startOidcExchange(searchParamsOf(request)));
  });

  app.get("/api/auth/oidc/callback", async (request, reply) => {
    const cookieHeader = headerValue(request.headers.cookie);
    return sendOidc(reply, await callbackOidcExchange({
      searchParams: searchParamsOf(request),
      binding: readCookie(cookieHeader, OIDC_COOKIE),
      iframe: headerValue(request.headers["sec-fetch-dest"]) === "iframe",
    }));
  });

  app.get("/api/auth/oidc/config", async (_request, reply) => {
    let enabled = false;
    try {
      enabled = !!getOidcConfig() && !isAuthDisabled();
    } catch {
      /* Do not expose configuration details. */
    }
    reply.header("Cache-Control", "no-store");
    return sendJson(reply, 200, { enabled, managed: isKeycloakMode() });
  });
};

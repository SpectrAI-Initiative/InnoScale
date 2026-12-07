import {
  AUTH_SESSION_COOKIE,
  AUTH_SESSION_EXPIRES_COOKIE,
  AUTH_SESSION_SIGNATURE_COOKIE,
} from "./constants";
import { shouldUseSecureAuthCookies } from "./policy";
import { signSessionToken } from "./session-signature";

/** Attributes shared by session cookies and the short-lived OIDC binding cookie. */
export type CookieOptions = {
  httpOnly: boolean;
  sameSite: "lax" | "strict" | "none";
  secure: boolean;
  path: string;
  expires?: Date;
  maxAge?: number;
};

export type SessionCookieOptions = CookieOptions & {
  sameSite: "lax";
  expires: Date;
};

export function sessionCookieOptions(expires: Date): SessionCookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: shouldUseSecureAuthCookies(),
    path: "/",
    expires,
  };
}

/** Cookie triples to attach for a live session (name, value, options). */
export function sessionCookieSet(
  token: string,
  expiresAt: string,
): Array<{ name: string; value: string; options: SessionCookieOptions }> {
  const options = sessionCookieOptions(new Date(expiresAt));
  return [
    { name: AUTH_SESSION_COOKIE, value: token, options },
    { name: AUTH_SESSION_EXPIRES_COOKIE, value: expiresAt, options },
    {
      name: AUTH_SESSION_SIGNATURE_COOKIE,
      value: signSessionToken(token),
      options: { ...options, httpOnly: true },
    },
  ];
}

/** Cookie clears for logout (name, empty value, expired options). */
export function sessionCookieClear(): Array<{ name: string; value: string; options: SessionCookieOptions }> {
  const options = sessionCookieOptions(new Date(0));
  return [
    { name: AUTH_SESSION_COOKIE, value: "", options },
    { name: AUTH_SESSION_EXPIRES_COOKIE, value: "", options },
    { name: AUTH_SESSION_SIGNATURE_COOKIE, value: "", options },
  ];
}

const SAME_SITE = { lax: "Lax", strict: "Strict", none: "None" } as const;

/** Serialize one Set-Cookie header value (no "Set-Cookie:" prefix). */
export function serializeSetCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path}`];
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.trunc(options.maxAge)}`);
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  parts.push(`SameSite=${SAME_SITE[options.sameSite]}`);
  return parts.join("; ");
}

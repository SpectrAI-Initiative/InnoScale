import crypto from "crypto";
import { AUTH_SESSION_COOKIE, AUTH_SESSION_SIGNATURE_COOKIE } from "./constants";

/** SHA-256 of the raw session token. Only this digest is stored in the database. */
export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("base64url");
}

export function createRawSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function readCookieFromCookieHeader(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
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

/**
 * Reads the raw session token from a Cookie header string.
 * Transport-agnostic on purpose: non-Next services parse the same cookies.
 */
export function readSessionTokenFromCookieHeader(
  cookieHeader: string | null | undefined,
): string | null {
  return readCookieFromCookieHeader(cookieHeader, AUTH_SESSION_COOKIE);
}

/**
 * Reads the token's HMAC signature cookie. It proves nothing on its own:
 * check it with `verifySessionSignature` from `./session-signature`.
 */
export function readSessionSignatureFromCookieHeader(
  cookieHeader: string | null | undefined,
): string | null {
  return readCookieFromCookieHeader(cookieHeader, AUTH_SESSION_SIGNATURE_COOKIE);
}

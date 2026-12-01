import crypto from "crypto";
import { AUTH_SESSION_COOKIE } from "./constants";

/** SHA-256 of the raw session token. Only this digest is stored in the database. */
export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("base64url");
}

export function createRawSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/**
 * Reads the raw session token from a Cookie header string.
 * Transport-agnostic on purpose: non-Next services parse the same cookies.
 */
export function readSessionTokenFromCookieHeader(
  cookieHeader: string | null | undefined,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== AUTH_SESSION_COOKIE) continue;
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

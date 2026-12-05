import crypto from "crypto";
import { describe, expect, it } from "vitest";
import { AUTH_SESSION_COOKIE, AUTH_SESSION_SIGNATURE_COOKIE } from "./constants";
import {
  createRawSessionToken,
  hashSessionToken,
  readSessionSignatureFromCookieHeader,
  readSessionTokenFromCookieHeader,
} from "./session-token";

describe("readSessionTokenFromCookieHeader", () => {
  it("reads the session token from a Cookie header", () => {
    const header = `other=value; ${AUTH_SESSION_COOKIE}=abc-123; theme=dark`;

    expect(readSessionTokenFromCookieHeader(header)).toBe("abc-123");
  });

  it("does not confuse sibling cookies with the session cookie", () => {
    const header = `${AUTH_SESSION_COOKIE}_sig=signature; ${AUTH_SESSION_COOKIE}_expires=soon`;

    expect(readSessionTokenFromCookieHeader(header)).toBeNull();
  });

  it("returns null when the header or the cookie value is missing", () => {
    expect(readSessionTokenFromCookieHeader(undefined)).toBeNull();
    expect(readSessionTokenFromCookieHeader("")).toBeNull();
    expect(readSessionTokenFromCookieHeader(`${AUTH_SESSION_COOKIE}=`)).toBeNull();
    expect(readSessionTokenFromCookieHeader(`${AUTH_SESSION_COOKIE}=; x=1`)).toBeNull();
  });

  it("decodes a percent-encoded value and tolerates a malformed escape", () => {
    expect(readSessionTokenFromCookieHeader(`${AUTH_SESSION_COOKIE}=a%2Bb%3D`)).toBe("a+b=");
    expect(readSessionTokenFromCookieHeader(`${AUTH_SESSION_COOKIE}=a%E0%A4%A`)).toBe("a%E0%A4%A");
  });
});

describe("readSessionSignatureFromCookieHeader", () => {
  it("reads the signature cookie next to the session cookie", () => {
    const header = `${AUTH_SESSION_COOKIE}=abc-123; ${AUTH_SESSION_SIGNATURE_COOKIE}=sig-456`;

    expect(readSessionSignatureFromCookieHeader(header)).toBe("sig-456");
  });

  it("does not mistake the session cookie for the signature", () => {
    expect(readSessionSignatureFromCookieHeader(`${AUTH_SESSION_COOKIE}=abc-123`)).toBeNull();
    expect(readSessionSignatureFromCookieHeader("")).toBeNull();
    expect(readSessionSignatureFromCookieHeader(undefined)).toBeNull();
  });
});

describe("session token helpers", () => {
  it("hashes with SHA-256 and base64url encoding", () => {
    const expected = crypto.createHash("sha256").update("token").digest("base64url");

    expect(hashSessionToken("token")).toBe(expected);
  });

  it("creates 32-byte base64url tokens", () => {
    const token = createRawSessionToken();

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createRawSessionToken()).not.toBe(token);
  });
});

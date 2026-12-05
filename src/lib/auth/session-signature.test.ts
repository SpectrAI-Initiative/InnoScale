import crypto from "crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  signSessionToken,
  verifySessionSignature,
} from "./session-signature";

const secrets = ["AUTH_SECRET", "NEXTAUTH_SECRET"];
const original = secrets.map((name) => process.env[name]);

afterEach(() => {
  secrets.forEach((name, index) => {
    if (original[index] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = original[index];
    }
  });
});

/** The middleware computes the signature with WebCrypto; the cookie must match it. */
async function signWithWebCrypto(secret: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token));
  return Buffer.from(signature).toString("base64url");
}

describe("session signature", () => {
  it("round-trips a token", () => {
    const token = "session-token";

    expect(verifySessionSignature(token, signSessionToken(token))).toBe(true);
  });

  it("matches the HMAC-SHA256 base64url the middleware computes, for every secret source", async () => {
    delete process.env.AUTH_SECRET;
    delete process.env.NEXTAUTH_SECRET;
    expect(signSessionToken("t")).toBe(
      await signWithWebCrypto("innoscale-development-secret", "t"),
    );

    process.env.NEXTAUTH_SECRET = "nextauth-secret";
    expect(signSessionToken("t")).toBe(await signWithWebCrypto("nextauth-secret", "t"));

    process.env.AUTH_SECRET = "auth-secret";
    expect(signSessionToken("t")).toBe(await signWithWebCrypto("auth-secret", "t"));
  });

  it("rejects a signature for another token, a wrong signature and an empty one", () => {
    const token = "session-token";
    const signature = signSessionToken(token);

    expect(verifySessionSignature("other-token", signature)).toBe(false);
    expect(verifySessionSignature(token, signature.slice(0, -1) + "x")).toBe(false);
    expect(verifySessionSignature(token, "")).toBe(false);
  });

  it("changes with the secret", () => {
    delete process.env.AUTH_SECRET;
    process.env.NEXTAUTH_SECRET = "secret-a";
    const withA = signSessionToken("session-token");

    process.env.NEXTAUTH_SECRET = "secret-b";
    expect(signSessionToken("session-token")).not.toBe(withA);
    expect(verifySessionSignature("session-token", withA)).toBe(false);
  });
});

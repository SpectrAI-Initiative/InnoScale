import crypto from "crypto";

/**
 * HMAC of the raw session token, carried in the `INNOSCALE_session_sig`
 * cookie. Transport-agnostic on purpose: the Next middleware and the
 * control plane both check it with the same key and the same wire format.
 */

function getSessionSigningSecret(): string {
  return (
    process.env.AUTH_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    "innoscale-development-secret"
  );
}

export function signSessionToken(token: string): string {
  return crypto
    .createHmac("sha256", getSessionSigningSecret())
    .update(token)
    .digest("base64url");
}

export function verifySessionSignature(token: string, signature: string): boolean {
  const expected = Buffer.from(signSessionToken(token));
  const provided = Buffer.from(signature);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

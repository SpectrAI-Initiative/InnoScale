import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Shared billing secret crypto (AES-256-GCM + AUTH_SECRET).
 * Primary use: server-only TokenHub `sk-` model keys (purpose `model-api-key`).
 * Purpose `access-key` remains only to decrypt any legacy `isk_` rows; new issuance is disabled.
 * Purpose strings must stay stable — changing them invalidates ciphertext already in MySQL.
 */
export type BillingSecretPurpose = "access-key" | "model-api-key";

function requireAuthSecret() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("Billing secret encryption requires AUTH_SECRET of at least 32 characters");
  }
  return secret;
}

function encryptionKey(purpose: BillingSecretPurpose) {
  return createHash("sha256").update(`billing-${purpose}:${requireAuthSecret()}`).digest();
}

/** Encrypt a billing secret for durable storage. Ciphertext is base64url(iv || tag || body). */
export function encryptBillingSecret(
  token: string,
  userId: string,
  purpose: BillingSecretPurpose,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(purpose), iv);
  cipher.setAAD(Buffer.from(userId));
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** Decrypt a value produced by encryptBillingSecret. Call only on trusted server paths. */
export function decryptBillingSecret(
  value: string,
  userId: string,
  purpose: BillingSecretPurpose,
) {
  const bytes = Buffer.from(value, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", encryptionKey(purpose), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(userId));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
}

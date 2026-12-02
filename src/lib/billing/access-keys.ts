import { createHash, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { eq } from "drizzle-orm";
import { userAccessKeys } from "@/lib/db/schema";
import type { Database } from "@/lib/db";
export type BillingTx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export function hashAccessKey(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
function encryptionKey() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("AccessKey encryption requires AUTH_SECRET of at least 32 characters");
  return createHash("sha256").update(`billing-access-key:${secret}`).digest();
}
function encrypt(token: string, userId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(userId));
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
export function decryptAccessKey(value: string, userId: string) {
  const bytes = Buffer.from(value, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", encryptionKey(), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(userId));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
}
/** Account lock must be held. Encryption permits owner retrieval after automatic issuance. */
export async function ensureAccessKeyForUser(tx: BillingTx, userId: string) {
  const [existing] = await tx.select().from(userAccessKeys).where(eq(userAccessKeys.userId, userId));
  if (existing) return null;
  const token = `isk_${randomBytes(32).toString("base64url")}`;
  await tx.insert(userAccessKeys).values({ userId, tokenHash: hashAccessKey(token), prefix: token.slice(0, 12), encryptedToken: encrypt(token, userId) });
  return token;
}

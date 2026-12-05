import { eq } from "drizzle-orm";
import { userModelApiKeys } from "@/lib/db/schema";
import {
  createTokenHubApiKey,
  isTokenHubProvisioningConfigured,
  TOKENHUB_API_KEY_DEFAULT_QUOTA,
} from "@/lib/ai/tokenhub-cam";
import { billingDb, ensureBillingSubject } from "./database";
import { decryptBillingSecret, encryptBillingSecret } from "./secret-crypto";

function maskPrefix(secret: string) {
  if (secret.length <= 10) return secret.slice(0, 4);
  return `${secret.slice(0, 5)}…${secret.slice(-4)}`;
}

function apiKeyNameForUser(userId: string) {
  const compact = userId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  return `innoscale-${compact || "user"}`.slice(0, 64);
}

/**
 * Server-only: decrypt the user's TokenHub sk- for an outbound model call.
 * Never expose this value (or the row) through billing/subscription UI or JSON APIs.
 */
export async function getStoredModelApiKey(userId: string): Promise<string | null> {
  const [row] = await billingDb
    .select({
      encryptedSecret: userModelApiKeys.encryptedSecret,
      status: userModelApiKeys.status,
    })
    .from(userModelApiKeys)
    .where(eq(userModelApiKeys.userId, userId))
    .limit(1);
  if (!row || row.status !== "enable") return null;
  return decryptBillingSecret(row.encryptedSecret, userId, "model-api-key");
}

/**
 * Ensure the user has a TokenHub maas API key (ciphertext only in MySQL).
 * No-op (returns null) when CAM provisioning credentials are absent.
 * Creates at most one key per user; respects the 200/主账号/地域 default quota.
 */
export async function ensureModelApiKeyForUser(
  userId: string,
): Promise<{ created: boolean; apiKeyId: string } | null> {
  if (!isTokenHubProvisioningConfigured()) return null;

  await ensureBillingSubject(userId);
  const [existing] = await billingDb
    .select({ apiKeyId: userModelApiKeys.apiKeyId })
    .from(userModelApiKeys)
    .where(eq(userModelApiKeys.userId, userId))
    .limit(1);
  if (existing) {
    return { created: false, apiKeyId: existing.apiKeyId };
  }

  const created = await createTokenHubApiKey({
    name: apiKeyNameForUser(userId),
    remark: `InnoScale user ${userId}`,
  });
  const now = new Date().toISOString();
  await billingDb.insert(userModelApiKeys).values({
    userId,
    provider: "tokenhub",
    apiKeyId: created.apiKeyId,
    encryptedSecret: encryptBillingSecret(created.apiKey, userId, "model-api-key"),
    // Ops-only mask in DB; never returned by subscription/usage presentation APIs.
    prefix: maskPrefix(created.apiKey),
    region: created.region,
    status: "enable",
    createdAt: now,
    updatedAt: now,
  });
  return { created: true, apiKeyId: created.apiKeyId };
}

export function modelApiKeyQuotaHint() {
  const quota = Number(process.env.TOKENHUB_API_KEY_QUOTA || TOKENHUB_API_KEY_DEFAULT_QUOTA);
  return Number.isInteger(quota) && quota > 0 ? quota : TOKENHUB_API_KEY_DEFAULT_QUOTA;
}

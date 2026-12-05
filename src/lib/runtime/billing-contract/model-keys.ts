/**
 * Port for per-user upstream model vendor keys (TokenHub sk-…), not InnoScale isk_ keys.
 * Secrets stay encrypted in MySQL; resolveSecret is server-only for outbound model calls.
 * Never wire this port into user-facing billing JSON or UI.
 */
export type ModelVendorKeyPort = {
  /** Billing ALS user when a request is inside runWithUser / guardRequest. */
  activeUserId(): string | undefined;
  /** Decrypt the stored TokenHub secret for this user, or null. */
  resolveSecret(userId: string): Promise<string | null>;
  /** Create TokenHub key if missing; null when CAM provisioning is not configured. */
  ensureForUser(userId: string): Promise<{ created: boolean; apiKeyId: string } | null>;
};

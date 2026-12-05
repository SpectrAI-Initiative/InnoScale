import type { Database } from "@/lib/db";

/** Shared transaction handle for billing ledger writers. */
export type BillingTx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Platform `isk_` AccessKeys are retired for now: no user-facing API auth product.
 * Table `user_access_keys` may still exist for historical rows; do not issue or accept new keys.
 * Per-user TokenHub model keys live in `model-api-keys.ts` / `secret-crypto.ts`.
 */

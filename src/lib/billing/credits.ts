/**
 * Ledger amounts are credits with one decimal place; provider usage is in tokens.
 * All credit math goes through the milli-credit scale (integer tenths) so that
 * JS float drift (0.1 + 0.2 = 0.30000000000000004) never reaches the ledger.
 */
export const TOKENS_PER_CREDIT = 20_000;
export const CREDIT_SCALE = 10; // one decimal place
export const MIN_BILLED_CREDITS = 0.1; // any non-zero usage bills at least 0.1
export const PERIOD_FREE_CREDITS = 5_000;
export const PERIOD_TIME_ZONE = "Asia/Shanghai";

/** Snap a number to a clean one-decimal credit value (e.g. 0.30000000000000004 -> 0.3). */
export function normalizeCredits(value: number): number {
  return Math.round(value * CREDIT_SCALE) / CREDIT_SCALE;
}

/** True when value is finite with at-most-one-decimal precision (any sign). */
export function isCreditAmount(value: unknown): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && Number.isSafeInteger(Math.round(value * CREDIT_SCALE))
    && Math.abs(value * CREDIT_SCALE - Math.round(value * CREDIT_SCALE)) < 1e-9;
}

export function tokensToCredits(tokens: number): number {
  if (!Number.isSafeInteger(tokens) || tokens < 0) {
    throw new RangeError("tokens must be a non-negative safe integer");
  }
  if (tokens === 0) return 0;
  // 1 credit = 20,000 tokens -> 0.1 credit = 2,000 tokens.
  // Round to the nearest tenth, then apply the 0.1 floor for any real usage.
  const rounded = Math.round(tokens / (TOKENS_PER_CREDIT / CREDIT_SCALE)) / CREDIT_SCALE;
  return Math.max(MIN_BILLED_CREDITS, normalizeCredits(rounded));
}

export function billingPeriodId(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PERIOD_TIME_ZONE, year: "numeric", month: "2-digit",
  }).formatToParts(now);
  return `${parts.find((part) => part.type === "year")!.value}-${parts.find((part) => part.type === "month")!.value}`;
}

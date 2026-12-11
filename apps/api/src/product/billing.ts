import { assertNotSuspended, ensurePeriodFreeGrant, getUsage } from "@/lib/billing/ledger";
import { activeBillingUserId, billingEnforced, withBillingUser } from "@/lib/billing/model";
import { withPaperUsage } from "@/lib/billing/paper-usage";
import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import type { FastifyRequest } from "fastify";

/**
 * Same admission as `billingRequest`, using the caller the control plane
 * already authenticated. Does not touch Next.
 */
export async function withProductBilling<T>(userId: string, work: () => Promise<T>): Promise<T> {
  if (!billingEnforced()) {
    return await withBillingUser(userId, () => work());
  }
  await ensurePeriodFreeGrant(userId);
  const usage = await getUsage(userId);
  assertNotSuspended(usage);
  if (usage.availableCredits <= 0) {
    throw new InsufficientCreditsError();
  }
  return await withBillingUser(userId, () => work());
}

type Settle = () => Promise<number | undefined>;

/** Paper-study metering: period grant, then `withPaperUsage` under the billing user. */
export async function withPaperBilling<T>(
  userId: string,
  label: string,
  signal: AbortSignal,
  work: (settle: Settle) => Promise<T>,
): Promise<T> {
  return withProductBilling(userId, async () => {
    const active = activeBillingUserId();
    if (!active) return work(async () => undefined);
    return withPaperUsage(active, `文献库 · ${label}`, signal, (settle) => work(settle));
  });
}

/** Aborts when the client disconnects, matching `NextRequest.signal`. */
export function clientAbortSignal(request: FastifyRequest): AbortSignal {
  const controller = new AbortController();
  if (request.raw.aborted) controller.abort();
  else request.raw.once("aborted", () => controller.abort());
  return controller.signal;
}

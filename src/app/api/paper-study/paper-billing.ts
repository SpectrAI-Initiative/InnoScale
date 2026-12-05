import type { NextRequest } from "next/server";
import { billingGate, modelVendorKeys } from "@/lib/runtime/billing-contract/default";
import { withPaperUsage } from "@/lib/billing/paper-usage";

export type SettlePaperUsage = () => Promise<number | undefined>;

export function paperBilling(request: NextRequest, label: string, handler: (settle: SettlePaperUsage) => Promise<Response>) {
  return billingGate.guardRequest(request, () => {
    const userId = modelVendorKeys.activeUserId();
    return userId
      ? withPaperUsage(userId, `文献库 · ${label}`, request.signal, handler)
      : handler(async () => undefined);
  });
}

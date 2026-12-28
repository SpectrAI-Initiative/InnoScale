/**
 * Front-end mirror of the control plane's billing presentation types.
 * The API exposes the same shape via GET /api/billing/usage and
 * GET /api/billing/subscription. Kept here so the SPA does not import from
 * the server-only src/lib (Next-free) module tree.
 */
export type TrendRange = "7d" | "30d" | "period";

export interface BillingContact {
  email: string | null;
  subject: string;
}

export interface UsageLedgerRow {
  id: string;
  at: string;
  kind: string;
  reason?: string | null;
  tokens: number;
  deltaCredits: number;
  balanceAfter: number;
}

export interface UsageTrendPoint {
  label: string;
  credits: number;
  tokens: number;
}

export interface UsageView {
  period: string;
  timezone: string;
  freeWindowActive: boolean;
  freeWindowUntil: string | null;
  periodCredits: number;
  tokensPerCredit: number;
  carryOverUnused: boolean;
  nextGrantAt: string | null;
  accountStatus: "active" | "exhausted";
  balanceCredits: number;
  reservedCredits: number;
  availableCredits: number;
  balanceTokens: number;
  totalCredits: number;
  grantedCredits: number;
  manualTopupCredits: number;
  usedCredits: number;
  usedTokens: number;
  usedPercent: number | null;
  trendUnit: "credit";
  trend: UsageTrendPoint[];
  ledger: UsageLedgerRow[];
  ledgerTruncated: boolean;
  contact: BillingContact;
  dataSource: "live";
  updatedAt: string;
}

export interface SubscriptionView {
  period: string;
  timezone: string;
  plan: {
    code: string;
    name: string;
    status: string;
    periodType: string;
    periodCredits: number;
    freeWindowUntil: string | null;
    tokensPerCredit: number;
    tokenEquivalent: number;
    nextGrantAt: string | null;
    carryOverUnused: boolean;
  };
  accessKey: {
    status: string;
    masked: string | null;
    createdAt: string | null;
    selfService: boolean;
  };
  contact: BillingContact;
  dataSource: "live";
  updatedAt: string;
}

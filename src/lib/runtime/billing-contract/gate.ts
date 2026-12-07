import type { AgentReplyMeter } from "./types";

/** Minimal request/response shapes so this contract is not tied to Next.js. */
export type BillingHttpRequest = { headers: Headers };
export type BillingHttpResponse = { status: number };

/** Control-plane admission: balance/eligibility only. */
export interface BillingGate {
  isEnforced(): boolean;
  ensurePeriodGrant(userId: string): Promise<{ granted: boolean }>;
  /** Reject when balance credits are <= 0. */
  assertAdmissible(userId: string): Promise<void>;
  /** Reject when available credits are <= 0 (HTTP guard path). */
  assertAvailable(userId: string): Promise<void>;
  runWithUser<T>(userId: string, work: () => T, replyMeter?: AgentReplyMeter): T;
  /**
   * Not implemented on the shared gate. The control plane admits requests
   * in its own routes.
   */
  guardRequest<T>(
    request: BillingHttpRequest,
    work: () => Promise<T>,
  ): Promise<T | BillingHttpResponse>;
  requireResearchCredits(sessionId: string): Promise<string>;
  withResearchBilling<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
}

import type { NextRequest, NextResponse } from "next/server";
import type { AgentReplyMeter } from "./types";

/** Control-plane admission: balance/eligibility only. */
export interface BillingGate {
  isEnforced(): boolean;
  ensurePeriodGrant(userId: string): Promise<{ granted: boolean }>;
  /** Reject when balance credits are <= 0. */
  assertAdmissible(userId: string): Promise<void>;
  /** Reject when available credits are <= 0 (HTTP guard path). */
  assertAvailable(userId: string): Promise<void>;
  runWithUser<T>(userId: string, work: () => T, replyMeter?: AgentReplyMeter): T;
  guardRequest<T>(request: NextRequest, work: () => Promise<T>): Promise<T | NextResponse>;
  requireResearchCredits(sessionId: string): Promise<string>;
  withResearchBilling<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
}

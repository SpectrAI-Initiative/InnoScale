import type { UIMessage } from "ai";

/** Shared billing DTOs. Callers must not import ledger/schema through this module. */

export class InsufficientCreditsError extends Error {
  readonly status = 402;
  constructor(available?: number, required?: number) {
    super(available !== undefined && required !== undefined
      ? `Insufficient credits (available=${available}, required=${required})`
      : "Insufficient credits");
  }
}

/** An administrator suspended the billing account: refused like an empty balance, whatever the balance is. */
export class BillingSuspendedError extends InsufficientCreditsError {
  constructor(readonly suspendedAt: string, readonly suspendedReason: string | null) {
    super();
    this.message = "Billing account suspended";
  }
}

export type ReplyUsage =
  | { status: "settled"; tokens: number; credits: number }
  | { status: "pending"; tokens?: number; credits?: number };

export type AgentTurnUsage = { tokens: number; credits: number };

export type AgentBillingAttribution = {
  agentRunId: string;
  agentWorkspaceId: string;
  agentSessionId: string | null;
};

export type AgentContinuationScope = [userId: string, workspaceId: string, sessionId: string | null];

export type VerifiedContinuation = {
  expires: number;
  remaining: number;
  usage: AgentTurnUsage;
};

export type AgentReplyMeter = {
  attribution: AgentBillingAttribution;
  deferSettlement: boolean;
  started: (id: string) => void;
  settled: (id: string, tokens: number, credits: number) => void;
  usage: () => ReplyUsage | undefined;
};

export function isAgentContinuation(message: UIMessage): boolean {
  return message.role === "user" && message.metadata !== null
    && typeof message.metadata === "object" && "autoContinuation" in message.metadata
    && message.metadata.autoContinuation === true;
}

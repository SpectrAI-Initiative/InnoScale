import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import type {
  AgentBillingAttribution,
  AgentContinuationScope,
  AgentReplyMeter,
  AgentTurnUsage,
  ReplyUsage,
  VerifiedContinuation,
} from "./types";

/** Model-boundary metering and Agent turn settlement. */
export interface UsageMeter {
  wrapModel(model: LanguageModelV3, explicitUserId?: string): LanguageModelV3;
  createReplyMeter(attribution: AgentBillingAttribution, deferSettlement?: boolean): AgentReplyMeter;
  settleTurn(
    userId: string,
    attribution: AgentBillingAttribution,
    usage: AgentTurnUsage,
    signal: AbortSignal,
    source?: string,
  ): Promise<void>;
  consumeContinuation(userId: string, runId: string): Promise<boolean>;
  issueContinuation(
    scope: AgentContinuationScope,
    runId: string,
    expires: number,
    remaining: number,
    usage: AgentTurnUsage,
  ): string;
  verifyContinuation(
    scope: AgentContinuationScope,
    runId: string,
    value: unknown,
  ): VerifiedContinuation | null;
  loadAgentReplyUsage(
    userId: string,
    workspaceId: string,
    sessionId: string,
    messages: UIMessage[],
  ): Promise<UIMessage[]>;
  persistResearchUsage<T>(
    sessionId: string,
    write: (usage: ReplyUsage | undefined) => Promise<T>,
  ): Promise<T>;
}

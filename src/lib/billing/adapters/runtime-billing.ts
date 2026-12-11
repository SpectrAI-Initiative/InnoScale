import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { BillingGate } from "@/lib/runtime/billing-contract/gate";
import type { UsageMeter } from "@/lib/runtime/billing-contract/meter";
import type {
  AgentContinuationScope,
  AgentReplyMeter,
  AgentTurnUsage,
} from "@/lib/runtime/billing-contract/types";
import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import {
  assertNotSuspended,
  consumeAgentContinuation,
  ensurePeriodFreeGrant,
  getUsage,
  settleAgentTurn,
} from "../ledger";
import { activeBillingUserId, billingEnforced, meteredModel, withBillingUser } from "../model";
import { issueContinuation, verifyContinuation } from "@/lib/runtime/billing-contract/continuation";
import type { ModelVendorKeyPort } from "@/lib/runtime/billing-contract/model-keys";
import { createAgentReplyMeter, loadAgentReplyUsage } from "../agent-reply-usage";
import { ensureModelApiKeyForUser, getStoredModelApiKey } from "../model-api-keys";
import { requireResearchCredits, withResearchBilling } from "../research";
import { persistResearchUsage } from "../research-reply-usage";

export function createRuntimeBilling(): {
  billingGate: BillingGate;
  usageMeter: UsageMeter;
  modelVendorKeys: ModelVendorKeyPort;
} {
  const billingGate: BillingGate = {
    isEnforced: billingEnforced,
    ensurePeriodGrant: ensurePeriodFreeGrant,
    async assertAdmissible(userId) {
      const usage = await getUsage(userId);
      assertNotSuspended(usage);
      if (usage.balanceCredits <= 0) throw new InsufficientCreditsError();
    },
    async assertAvailable(userId) {
      const usage = await getUsage(userId);
      assertNotSuspended(usage);
      if (usage.availableCredits <= 0) throw new InsufficientCreditsError();
    },
    runWithUser: withBillingUser,
    async guardRequest() {
      throw new Error(
        "billingGate.guardRequest is not implemented. Admit the request in the control-plane route.",
      );
    },
    requireResearchCredits,
    withResearchBilling,
  };

  const usageMeter: UsageMeter = {
    wrapModel(model: LanguageModelV3, explicitUserId?: string) {
      return meteredModel(model, explicitUserId) as LanguageModelV3;
    },
    createReplyMeter(attribution, deferSettlement = false) {
      return createAgentReplyMeter(attribution, deferSettlement) as AgentReplyMeter;
    },
    settleTurn(userId, attribution, usage, signal, source) {
      return settleAgentTurn(userId, attribution, usage, signal, source);
    },
    consumeContinuation: consumeAgentContinuation,
    issueContinuation(
      scope: AgentContinuationScope,
      runId: string,
      expires: number,
      remaining: number,
      usage: AgentTurnUsage,
    ) {
      return issueContinuation(scope, runId, expires, remaining, usage);
    },
    verifyContinuation(scope, runId, value) {
      return verifyContinuation(scope, runId, value);
    },
    loadAgentReplyUsage,
    persistResearchUsage,
  };

  const modelVendorKeys: ModelVendorKeyPort = {
    activeUserId: activeBillingUserId,
    resolveSecret: getStoredModelApiKey,
    ensureForUser: ensureModelApiKeyForUser,
  };

  return { billingGate, usageMeter, modelVendorKeys };
}

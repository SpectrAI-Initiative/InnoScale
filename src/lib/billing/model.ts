import { getPaperUsage } from "./paper-usage";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { wrapLanguageModel } from "ai";
import type { LanguageModelV3, LanguageModelV3Usage } from "@ai-sdk/provider";
import { commit, openUsage, releaseUnverifiedReservation } from "./ledger";
import type { AgentReplyMeter } from "@/lib/runtime/billing-contract/types";
import { recordResearchSettlement } from "./research-reply-usage";
import { tokensToCredits } from "./credits";

const owners = new AsyncLocalStorage<{ userId: string; reply?: AgentReplyMeter; source?: string }>();
export function withBillingUser<T>(userId: string, work: () => T, reply?: AgentReplyMeter, source?: string): T {
  return owners.run({ userId, reply, source }, work);
}
export function activeBillingUserId(): string | undefined {
  return owners.getStore()?.userId;
}
export function billingEnforced() {
  const value = process.env.BILLING_ENFORCEMENT_ENABLED ?? "false";
  if (value !== "true" && value !== "false") throw new Error("Invalid BILLING_ENFORCEMENT_ENABLED");
  return value === "true";
}
function usageTokens(usage: LanguageModelV3Usage) {
  const input = usage.inputTokens.total;
  const output = usage.outputTokens.total;
  if (input === undefined || output === undefined) throw new Error("Provider omitted usage; billing requires reconciliation");
  const tokens = input + output;
  tokensToCredits(tokens);
  return tokens;
}
/** Meter provider usage after a request has been admitted. */
export function meteredModel(model: LanguageModelV3, explicitUserId?: string) {
  return wrapLanguageModel({ model, middleware: {
    specificationVersion: "v3",
    async transformParams({ params }) {
      if (!billingEnforced()) return params;
      // Text request upper estimate. Multimodal requests need a provider-specific tariff.
      if (params.prompt.some(message => typeof message.content !== "string" && message.content.some(part => part.type === "file"))) {
        throw new Error("Billing does not support file inputs for this provider");
      }
      return { ...params, maxOutputTokens: Math.min(params.maxOutputTokens ?? 8192, 8192) };
    },
    async wrapGenerate({ doGenerate }) {
      if (!billingEnforced()) return doGenerate();
      const context = owners.getStore();
      const userId = explicitUserId ?? context?.userId;
      const reply = context?.userId === userId ? context?.reply : undefined;
      if (!userId) throw new Error("Missing billing user context");
      const paper = getPaperUsage(userId);
      const deferred = reply?.deferSettlement || Boolean(paper);
      const id = randomUUID();
      if (!deferred) await openUsage(userId, id, reply?.attribution);
      reply?.started(id);
      try {
        const result = await doGenerate();
        const tokens = usageTokens(result.usage);
        if (!deferred) await (context?.source ? commit(userId, id, tokens, context.source) : commit(userId, id, tokens));
        if (paper) paper.tokens += tokens;
        reply?.settled(id, tokens, tokensToCredits(tokens));
        // Record display usage even when settlement is deferred to the end of a
        // research run. The recorder is a no-op outside withResearchUsage (e.g.
        // normal agent turns), so this only affects Deep Research. The final
        // credit amount is derived from the summed tokens, not summed ceils.
        recordResearchSettlement(userId, tokens, tokensToCredits(tokens));
        return result;
      } catch (error) {
        if (!deferred) await releaseUnverifiedReservation(userId, id);
        throw error;
      }
    },
    async wrapStream({ doStream }) {
      if (!billingEnforced()) return doStream();
      const context = owners.getStore();
      const userId = explicitUserId ?? context?.userId;
      const reply = context?.userId === userId ? context?.reply : undefined;
      if (!userId) throw new Error("Missing billing user context");
      const paper = getPaperUsage(userId);
      const deferred = reply?.deferSettlement || Boolean(paper);
      const id = randomUUID();
      if (!deferred) await openUsage(userId, id, reply?.attribution);
      reply?.started(id);
      let result;
      try {
        result = await doStream();
      } catch (error) {
        if (!deferred) await releaseUnverifiedReservation(userId, id);
        throw error;
      }
      const reader = result.stream.getReader();
      let finished = false;
      const releaseIfUnverified = () => finished || deferred
        ? Promise.resolve()
        : releaseUnverifiedReservation(userId, id);

      return { ...result, stream: new ReadableStream({
        async pull(controller) {
          try {
            const { done, value: chunk } = await reader.read();
            if (done) {
              if (!finished) throw new Error("Stream ended without usage; billing requires reconciliation");
              controller.close();
              return;
            }
            if (chunk.type === "finish" && !finished) {
              const tokens = usageTokens(chunk.usage);
              if (!deferred) await (context?.source ? commit(userId, id, tokens, context.source) : commit(userId, id, tokens));
              if (paper) paper.tokens += tokens;
              reply?.settled(id, tokens, tokensToCredits(tokens));
              recordResearchSettlement(userId, tokens, tokensToCredits(tokens));
              finished = true;
            }
            controller.enqueue(chunk);
          } catch (error) {
            await releaseIfUnverified();
            await reader.cancel(error).catch(() => undefined);
            controller.error(error);
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            await releaseIfUnverified();
          }
        },
      }) };
    },
  } });
}

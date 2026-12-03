import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { wrapLanguageModel } from "ai";
import type { LanguageModelV3, LanguageModelV3Usage } from "@ai-sdk/provider";
import { commit, ensurePeriodFreeGrant, reserve } from "./ledger";
import type { AgentReplyMeter } from "./agent-reply-usage";
import { tokensToCredits } from "./credits";

const owners = new AsyncLocalStorage<{ userId: string; reply?: AgentReplyMeter }>();
export function withBillingUser<T>(userId: string, work: () => T, reply?: AgentReplyMeter): T {
  return owners.run({ userId, reply }, work);
}
export function billingEnforced() {
  const value = process.env.BILLING_ENFORCEMENT_ENABLED ?? "false";
  if (value !== "true" && value !== "false") throw new Error("Invalid BILLING_ENFORCEMENT_ENABLED");
  return value === "true";
}
function usageTokens(usage: LanguageModelV3Usage) {
  const input = usage.inputTokens.total;
  const output = usage.outputTokens.total;
  if (input === undefined || output === undefined) throw new Error("Provider omitted usage; billing reservation retained for reconciliation");
  const tokens = input + output;
  tokensToCredits(tokens);
  return tokens;
}
/** Each model request reserves separately; tool loops cannot reuse spent credits. */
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
    async wrapGenerate({ doGenerate, params }) {
      if (!billingEnforced()) return doGenerate();
      const context = owners.getStore();
      const userId = explicitUserId ?? context?.userId;
      const reply = context?.userId === userId ? context?.reply : undefined;
      if (!userId) throw new Error("Missing billing user context");
      await ensurePeriodFreeGrant(userId);
      const id = randomUUID();
      const tokenBound = Buffer.byteLength(JSON.stringify({ prompt: params.prompt, tools: params.tools })) * 4 + 4096 + (params.maxOutputTokens ?? 8192);
      await reserve(userId, id, tokensToCredits(tokenBound), reply?.attribution);
      reply?.started(id);
      // Unknown provider failures retain the hold: refunding could permit free retries.
      const result = await doGenerate();
      const tokens = usageTokens(result.usage);
      await commit(userId, id, tokens);
      reply?.settled(id, tokens, tokensToCredits(tokens));
      return result;
    },
    async wrapStream({ doStream, params }) {
      if (!billingEnforced()) return doStream();
      const context = owners.getStore();
      const userId = explicitUserId ?? context?.userId;
      const reply = context?.userId === userId ? context?.reply : undefined;
      if (!userId) throw new Error("Missing billing user context");
      await ensurePeriodFreeGrant(userId);
      const id = randomUUID();
      const tokenBound = Buffer.byteLength(JSON.stringify({ prompt: params.prompt, tools: params.tools })) * 4 + 4096 + (params.maxOutputTokens ?? 8192);
      await reserve(userId, id, tokensToCredits(tokenBound), reply?.attribution);
      reply?.started(id);
      const result = await doStream();
      let finished = false;
      return { ...result, stream: result.stream.pipeThrough(new TransformStream({
        async transform(chunk, controller) {
          if (chunk.type === "finish") {
            const tokens = usageTokens(chunk.usage);
            await commit(userId, id, tokens);
            reply?.settled(id, tokens, tokensToCredits(tokens));
            finished = true;
          }
          controller.enqueue(chunk);
        },
        flush() {
          if (!finished) throw new Error("Stream ended without usage; billing reservation retained for reconciliation");
        },
      })) };
    },
  } });
}

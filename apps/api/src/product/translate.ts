import { generateText } from "ai";
import type { FastifyPluginAsync } from "fastify";
import { getConfiguredModel, isAIAvailable } from "@/lib/ai/provider";
import { clientAbortSignal, withProductBilling } from "./billing";
import { readJson, requireUser, sendError, sendJson, type ProductRouteOptions } from "./http";
import { deepResearchErrorPayload } from "@/lib/deep-research/route-core";

export const translatePlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.post("/api/translate", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      return await withProductBilling(auth.user.id, async () => {
        const { texts, targetLanguage } = await readJson<{ texts?: unknown; targetLanguage?: unknown }>(request);
        if (!texts || !Array.isArray(texts) || texts.length === 0 || !targetLanguage || typeof targetLanguage !== "string") {
          return sendError(reply, "Missing texts array or targetLanguage", 400);
        }
        if (!isAIAvailable()) {
          return sendError(reply, "AI is not configured. Please set API keys in settings.", 503);
        }

        const model = await getConfiguredModel();
        const numbered = texts.map((text: string, index: number) => `[${index}] ${text}`).join("\n");
        const { text: result } = await generateText({
          model,
          system: `You are a professional translator. Translate each numbered line to ${targetLanguage}. Keep the [N] prefix for each line. Only output translations, no explanations. If a line is empty or "—", keep it as is.`,
          prompt: numbered,
          abortSignal: clientAbortSignal(request),
        });

        const translations: string[] = new Array(texts.length).fill("");
        for (const line of result.split("\n")) {
          const match = line.match(/^\[(\d+)\]\s*(.*)/);
          if (!match) continue;
          const index = parseInt(match[1], 10);
          if (index >= 0 && index < texts.length) translations[index] = match[2].trim();
        }
        return sendJson(reply, 200, { translations });
      });
    } catch (error) {
      request.log.error({ err: error }, "translation failed");
      const payload = deepResearchErrorPayload(error, "Translation failed");
      const message = error instanceof Error ? error.message : "Translation failed";
      return sendError(reply, payload.status === 402 ? payload.body.error : message, payload.status === 402 ? 402 : 500);
    }
  });
};

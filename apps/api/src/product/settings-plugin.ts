import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { remoteAgentConfigured } from "@/lib/ai/remote-agent-config";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  PROVIDERS,
  isSelectableModel,
  resolveSelectableModel,
} from "@/lib/ai/models";
import { getCurrentEnv } from "@/lib/ai/provider-env";
import { ensureEffectiveWorkspaceRoots } from "@/lib/auth/workspace-roots";
import { getK8sConfig, invalidateK8sConfigCache, SETTINGS_TO_ENV } from "@/lib/cluster/config";
import { db } from "@/lib/db";
import { appSettings } from "@/lib/db/schema";
import { updateEnvLocal } from "@/lib/env-file";
import {
  objectBody,
  requireUser,
  sendError,
  settingsStatus,
  type ProductRouteOptions,
} from "./http";

function baseUrlEnvKey(providerId: string): string {
  return `${providerId.toUpperCase()}_BASE_URL`;
}

function getProviderEnvInfo() {
  const env = getCurrentEnv();
  const providerKeys: Record<string, boolean> = {};
  const providerBaseUrls: Record<string, string> = {};
  for (const provider of Object.values(PROVIDERS)) {
    providerKeys[provider.id] = !!env[provider.envKey];
    providerBaseUrls[provider.id] = env[baseUrlEnvKey(provider.id)] || "";
  }
  return { providerKeys, providerBaseUrls };
}

/**
 * Settings route. The JSON shape is:
 * every signed-in user receives workspace roots; `style_theme` and the
 * provider/cluster fields stay on the admin payload. PATCH remains admin-only.
 */
export const settingsPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.get("/api/settings", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;

      const settings = await db.select().from(appSettings);
      const settingsMap: Record<string, string> = {};
      for (const row of settings) {
        settingsMap[row.key] = row.value;
      }

      const env = getCurrentEnv();
      const selected = resolveSelectableModel(
        env.LLM_PROVIDER || settingsMap.llm_provider || DEFAULT_PROVIDER,
        env.LLM_MODEL || settingsMap.llm_model || DEFAULT_MODEL,
      );
      const { providerKeys, providerBaseUrls } = getProviderEnvInfo();
      let workspaceRoots: string[] = [];
      try {
        workspaceRoots = ensureEffectiveWorkspaceRoots(auth);
      } catch (error) {
        console.error("[settings] ensureEffectiveWorkspaceRoots failed", error);
        workspaceRoots = [];
      }
      const hasHfToken = !!settingsMap.hf_token || !!env.HF_TOKEN;
      const common = {
        llmProvider: selected.providerId,
        llmModel: selected.modelId,
        contextMode: settingsMap.context_mode || "normal",
        maxMode: settingsMap.max_mode !== "false",
        workspaceRoots,
        defaultBrowsePath: workspaceRoots[0] || "",
        hasAIKey: Object.values(providerKeys).some(Boolean),
        remoteModelProxy: remoteAgentConfigured(),
        configuredProviders: Object.entries(providerKeys)
          .filter(([, configured]) => configured)
          .map(([id]) => id),
      };

      if (auth.user.role !== "admin") {
        return reply.send(common);
      }

      return reply.send({
        ...common,
        hasOpenAIKey: providerKeys.openai ?? false,
        hasAnthropicKey: providerKeys.anthropic ?? false,
        hasGeminiKey: providerKeys.gemini ?? false,
        hasGithubToken: !!env.GITHUB_TOKEN,
        hasHfToken,
        hfTokenSource: settingsMap.hf_token ? "db" : (env.HF_TOKEN ? "env" : null),
        providerKeys,
        providerBaseUrls,
        feishuBotEnabled:
          env.FEISHU_BOT_ENABLED === "true" &&
          !!env.FEISHU_APP_ID &&
          !!env.FEISHU_APP_SECRET &&
          !!env.FEISHU_VERIFICATION_TOKEN,
        wechatBotEnabled:
          env.WECHAT_BOT_ENABLED === "true" &&
          !!env.WECHAT_CORP_ID &&
          !!env.WECHAT_CORP_SECRET &&
          !!env.WECHAT_TOKEN &&
          !!env.WECHAT_ENCODING_AES_KEY &&
          !!env.WECHAT_AGENT_ID,
        styleTheme: settingsMap.style_theme || "default",
        k8sConfig: await getK8sConfig(),
      });
    } catch (error) {
      const failure = settingsStatus(error, "Failed to get settings");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.patch("/api/settings", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      if (auth.user.role !== "admin") {
        return sendError(reply, 403, "Admin access required");
      }

      const body = objectBody(request);
      if (typeof body.llm_provider === "string" || typeof body.llm_model === "string") {
        const provider = typeof body.llm_provider === "string" ? body.llm_provider : DEFAULT_PROVIDER;
        const model = typeof body.llm_model === "string" ? body.llm_model : DEFAULT_MODEL;
        if (!isSelectableModel(provider, model)) {
          return sendError(reply, 400, `Model "${provider}/${model}" is outside the active catalog.`);
        }
      }

      for (const [key, value] of Object.entries(body)) {
        if (typeof value !== "string") continue;

        const existing = await db
          .select()
          .from(appSettings)
          .where(eq(appSettings.key, key))
          .limit(1);

        if (existing.length > 0) {
          await db.update(appSettings).set({ value }).where(eq(appSettings.key, key));
        } else {
          await db.insert(appSettings).values({ key, value });
        }
      }

      const envUpdates: Record<string, string> = {};
      if (typeof body.llm_provider === "string") envUpdates.LLM_PROVIDER = body.llm_provider;
      if (typeof body.llm_model === "string") envUpdates.LLM_MODEL = body.llm_model;

      for (const provider of Object.values(PROVIDERS)) {
        const apiKeyField = `${provider.id}_api_key`;
        if (typeof body[apiKeyField] === "string" && body[apiKeyField]) {
          envUpdates[provider.envKey] = body[apiKeyField];
        }
        const baseUrlField = `${provider.id}_base_url`;
        if (typeof body[baseUrlField] === "string") {
          envUpdates[baseUrlEnvKey(provider.id)] = body[baseUrlField];
        }
      }
      if (typeof body.github_token === "string" && body.github_token) {
        envUpdates.GITHUB_TOKEN = body.github_token;
      }
      for (const [settingsKey, envKey] of Object.entries(SETTINGS_TO_ENV)) {
        if (typeof body[settingsKey] === "string") {
          envUpdates[envKey] = body[settingsKey];
        }
      }

      if (Object.keys(envUpdates).length > 0) {
        updateEnvLocal(envUpdates);
        for (const [key, value] of Object.entries(envUpdates)) {
          process.env[key] = value;
        }
        invalidateK8sConfigCache();
      }

      return reply.send({ success: true });
    } catch (error) {
      const failure = settingsStatus(error, "Failed to update settings");
      return sendError(reply, failure.status, failure.error);
    }
  });
};

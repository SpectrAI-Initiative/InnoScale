import { getCurrentEnv } from "@/lib/ai/provider-env";
import { PROVIDERS } from "@/lib/ai/models";
import type { DeepResearchConfig } from "./types";

export type ModelRoute = { provider: string; modelId: string };

// 终稿/长文撰写固定走高阶档。这里使用对外别名而不是底层路由，
// 会话与节点里记录的 assignedModel 才不会是供应商原始模型名。
const LONG_FORM_FINAL_REPORT_PREFERENCES: ModelRoute[] = [
  { provider: "scireasoner", modelId: "sci-reasoner-max" },
];

function isConfiguredProvider(providerId: string): boolean {
  const env = getCurrentEnv();
  const provider = PROVIDERS[providerId as keyof typeof PROVIDERS];
  if (!provider) {
    return false;
  }

  return Boolean(env[provider.envKey]);
}

function isKnownModelRoute(route: ModelRoute): boolean {
  const provider = PROVIDERS[route.provider as keyof typeof PROVIDERS];
  if (!provider) {
    return false;
  }

  return provider.models.some((model) => model.id === route.modelId);
}

export function getPreferredFinalReportModelRoute(
  fallbackRoute?: ModelRoute | null,
): ModelRoute | null {
  for (const route of LONG_FORM_FINAL_REPORT_PREFERENCES) {
    if (isConfiguredProvider(route.provider) && isKnownModelRoute(route)) {
      return route;
    }
  }

  if (fallbackRoute && isKnownModelRoute(fallbackRoute)) {
    return fallbackRoute;
  }

  return null;
}

export function getDefaultDeepResearchModelOverrides(
  resolvedModel?: ModelRoute | null,
): DeepResearchConfig["modelOverrides"] | undefined {
  const finalReportRoute = getPreferredFinalReportModelRoute(resolvedModel ?? null);
  if (!finalReportRoute) {
    return undefined;
  }

  if (
    resolvedModel
    && resolvedModel.provider === finalReportRoute.provider
    && resolvedModel.modelId === finalReportRoute.modelId
  ) {
    return undefined;
  }

  return {
    research_asset_reuse_specialist: finalReportRoute,
  };
}

export function buildDeepResearchConfigWithRoleOverrides(input: {
  config: DeepResearchConfig;
  resolvedModel: ModelRoute;
}): DeepResearchConfig {
  const defaultOverrides = getDefaultDeepResearchModelOverrides(input.resolvedModel);
  const mergedOverrides = input.config.modelOverrides ?? defaultOverrides;

  return {
    ...input.config,
    resolvedModel: input.resolvedModel,
    modelOverrides: mergedOverrides,
  };
}

export function buildDeepResearchConfigForResolvedModel(
  config: DeepResearchConfig,
  resolvedModel: ModelRoute,
  overrides?: Partial<DeepResearchConfig>,
): DeepResearchConfig {
  return buildDeepResearchConfigWithRoleOverrides({
    config: {
      ...config,
      ...overrides,
      resolvedModel,
    },
    resolvedModel,
  });
}

export function hasDeepResearchModelConfigDrift(
  currentConfig: DeepResearchConfig,
  nextConfig: DeepResearchConfig,
): boolean {
  return currentConfig.resolvedModel?.provider !== nextConfig.resolvedModel?.provider
    || currentConfig.resolvedModel?.modelId !== nextConfig.resolvedModel?.modelId
    || JSON.stringify(currentConfig.modelOverrides ?? null) !== JSON.stringify(nextConfig.modelOverrides ?? null);
}

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { buildRuntimeConfig, getAgentRuntimeConfig, type AgentRuntimeConfig } from "@/api/runtime-config";
import { controlPlaneRuntimeApi, type AgentRuntimeApi } from "@/api/opencode-runtime";
import { createOpenCodeAppLoader, type OpenCodeAppLoader } from "./opencode/load-opencode-app";
import { AgentRuntimeContext, FALLBACK_APP_BASE_URL, type AgentRuntimeContextValue } from "./agent-runtime-context";

interface AgentRuntimeProviderProps {
  children: ReactNode;
  /** Fixed config, for tests. Without it the config is resolved from the control plane / build. */
  config?: AgentRuntimeConfig;
  runtimeApi?: AgentRuntimeApi;
  appLoader?: OpenCodeAppLoader;
}

export function AgentRuntimeProvider({ children, config: providedConfig, runtimeApi, appLoader }: AgentRuntimeProviderProps) {
  const [resolvedConfig, setResolvedConfig] = useState<AgentRuntimeConfig | null>(providedConfig ?? null);

  useEffect(() => {
    if (providedConfig) return;
    let alive = true;
    void getAgentRuntimeConfig()
      .catch(() => buildRuntimeConfig())
      .then((config) => {
        if (alive) setResolvedConfig(config);
      });
    return () => {
      alive = false;
    };
  }, [providedConfig]);

  const config = providedConfig ?? resolvedConfig;
  const appBaseUrl = config?.opencodeAppBaseUrl ?? FALLBACK_APP_BASE_URL;
  const loader = useMemo(
    () => appLoader ?? createOpenCodeAppLoader({ appBaseUrl }),
    [appLoader, appBaseUrl],
  );

  const value = useMemo<AgentRuntimeContextValue>(
    () => ({ config, runtimeApi: runtimeApi ?? controlPlaneRuntimeApi, appLoader: loader }),
    [config, runtimeApi, loader],
  );

  return <AgentRuntimeContext.Provider value={value}>{children}</AgentRuntimeContext.Provider>;
}

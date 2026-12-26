import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useInRouterContext, useLocation } from "react-router";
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

const PUBLIC_AUTH_PATHS = new Set(["/login", "/register"]);

function useRuntimeConfigResolution(providedConfig: AgentRuntimeConfig | undefined, skipFetch: boolean) {
  const [resolvedConfig, setResolvedConfig] = useState<AgentRuntimeConfig | null>(providedConfig ?? null);

  useEffect(() => {
    if (providedConfig) return;
    if (skipFetch) {
      setResolvedConfig((current) => current ?? buildRuntimeConfig());
      return;
    }
    let alive = true;
    void getAgentRuntimeConfig()
      .catch(() => buildRuntimeConfig())
      .then((config) => {
        if (alive) setResolvedConfig(config);
      });
    return () => {
      alive = false;
    };
  }, [providedConfig, skipFetch]);

  return providedConfig ?? resolvedConfig;
}

function AgentRuntimeProviderBody({
  children,
  config,
  runtimeApi,
  appLoader,
}: {
  children: ReactNode;
  config: AgentRuntimeConfig | null;
  runtimeApi?: AgentRuntimeApi;
  appLoader?: OpenCodeAppLoader;
}) {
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

function RouterAwareAgentRuntimeProvider({ children, config: providedConfig, runtimeApi, appLoader }: AgentRuntimeProviderProps) {
  const { pathname } = useLocation();
  const skipFetch = PUBLIC_AUTH_PATHS.has(pathname);
  const config = useRuntimeConfigResolution(providedConfig, skipFetch);
  return (
    <AgentRuntimeProviderBody config={config} runtimeApi={runtimeApi} appLoader={appLoader}>
      {children}
    </AgentRuntimeProviderBody>
  );
}

function StandaloneAgentRuntimeProvider({ children, config: providedConfig, runtimeApi, appLoader }: AgentRuntimeProviderProps) {
  const config = useRuntimeConfigResolution(providedConfig, false);
  return (
    <AgentRuntimeProviderBody config={config} runtimeApi={runtimeApi} appLoader={appLoader}>
      {children}
    </AgentRuntimeProviderBody>
  );
}

export function AgentRuntimeProvider(props: AgentRuntimeProviderProps) {
  const inRouter = useInRouterContext();
  return inRouter ? <RouterAwareAgentRuntimeProvider {...props} /> : <StandaloneAgentRuntimeProvider {...props} />;
}

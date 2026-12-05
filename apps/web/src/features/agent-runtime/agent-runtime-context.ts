import { createContext, useContext } from "react";
import { controlPlaneRuntimeApi, type AgentRuntimeApi } from "@/api/opencode-runtime";
import type { AgentRuntimeConfig } from "@/api/runtime-config";
import { createOpenCodeAppLoader, type OpenCodeAppLoader } from "./opencode/load-opencode-app";

export interface AgentRuntimeContextValue {
  /** Null until the runtime config is resolved. */
  config: AgentRuntimeConfig | null;
  runtimeApi: AgentRuntimeApi;
  /** Loads the official App build of a pin. Shared by every consumer of a page load. */
  appLoader: OpenCodeAppLoader;
}

const FALLBACK_APP_BASE_URL = "/opencode-app";

export const AgentRuntimeContext = createContext<AgentRuntimeContextValue>({
  config: null,
  runtimeApi: controlPlaneRuntimeApi,
  appLoader: createOpenCodeAppLoader({ appBaseUrl: FALLBACK_APP_BASE_URL }),
});

export function useAgentRuntimeContext(): AgentRuntimeContextValue {
  return useContext(AgentRuntimeContext);
}

export { FALLBACK_APP_BASE_URL };

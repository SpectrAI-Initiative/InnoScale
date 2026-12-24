import { ApiError, apiRequest } from "./http";

/**
 * AGENT_RUNTIME: which engine handles Agent conversations.
 * After I7 only "opencode" remains.
 */
export type AgentRuntimeMode = "opencode";

export function parseAgentRuntimeMode(value: unknown): AgentRuntimeMode | null {
  return value === "opencode" ? value : null;
}

export interface AgentRuntimeConfig {
  agentRuntime: AgentRuntimeMode;
  /** Same-origin Agent Gateway the official App connects to. Never a sandbox address. */
  opencodeGatewayBaseUrl: string;
  /** Base path serving the official App builds: `${base}/${pinId}/manifest.json`. */
  opencodeAppBaseUrl: string;
  /** Pin in resource/opencode/pins/active.json, as reported by the control plane. */
  activePin: string | null;
  /** Whether the control plane supplied the values or they are build-time fallbacks. */
  source: "control-plane" | "build";
  /** Why the control plane config was not used, when it was reachable but unusable. */
  warning: string | null;
}

const DEFAULT_GATEWAY_URL = "/api/opencode";
const DEFAULT_APP_BASE_URL = "/opencode-app";

interface BuildEnv {
  VITE_AGENT_RUNTIME?: string;
  VITE_OPENCODE_GATEWAY_URL?: string;
  VITE_OPENCODE_APP_BASE_URL?: string;
}

function trimToNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Same-origin paths only: the browser must not be pointed at another origin. A backslash counts as a slash. */
function sameOriginPathOrNull(value: unknown, fallback: string): string {
  const trimmed = trimToNull(value);
  if (!trimmed) return fallback;
  // A backslash is a second slash to the browser: "/\host" would leave the origin.
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) return fallback;
  return trimmed.replace(/\/+$/, "") || fallback;
}

/** Values compiled into the bundle. The control plane config overrides them when present. */
export function buildRuntimeConfig(env: BuildEnv = import.meta.env): AgentRuntimeConfig {
  return {
    agentRuntime: parseAgentRuntimeMode(env.VITE_AGENT_RUNTIME) ?? "opencode",
    opencodeGatewayBaseUrl: sameOriginPathOrNull(env.VITE_OPENCODE_GATEWAY_URL, DEFAULT_GATEWAY_URL),
    opencodeAppBaseUrl: sameOriginPathOrNull(env.VITE_OPENCODE_APP_BASE_URL, DEFAULT_APP_BASE_URL),
    activePin: null,
    source: "build",
    warning: null,
  };
}

/** Applies the fields the control plane provides onto the build-time config. */
export function mergeRuntimeConfig(build: AgentRuntimeConfig, remote: unknown): AgentRuntimeConfig {
  const value = typeof remote === "object" && remote !== null ? (remote as Record<string, unknown>) : {};
  return {
    ...build,
    agentRuntime: parseAgentRuntimeMode(value.agentRuntime) ?? build.agentRuntime,
    opencodeGatewayBaseUrl: sameOriginPathOrNull(value.opencodeGatewayBaseUrl, build.opencodeGatewayBaseUrl),
    opencodeAppBaseUrl: sameOriginPathOrNull(value.opencodeAppBaseUrl, build.opencodeAppBaseUrl),
    activePin: trimToNull(value.activePin),
    source: "control-plane",
    warning: null,
  };
}

export const RUNTIME_CONFIG_PATH = "/api/agent-runtime/config";

/**
 * contract(xinping-liu): optional control-plane endpoint.
 *   GET /api/agent-runtime/config
 *   → { agentRuntime, opencodeGatewayBaseUrl, opencodeAppBaseUrl, activePin }
 * Until it exists (404) the build-time values are used.
 */
export async function loadRuntimeConfig(
  request: (path: string) => Promise<unknown> = (path) => apiRequest<unknown>(path),
  build: AgentRuntimeConfig = buildRuntimeConfig(),
): Promise<AgentRuntimeConfig> {
  try {
    return mergeRuntimeConfig(build, await request(RUNTIME_CONFIG_PATH));
  } catch (error) {
    // 404 is the normal state before the control plane ships the endpoint.
    if (error instanceof ApiError && error.status === 404) return build;
    const reason = error instanceof Error ? error.message : String(error);
    return { ...build, warning: `Agent runtime config from the control plane was not usable (${reason}); using build-time values.` };
  }
}

let cachedConfig: Promise<AgentRuntimeConfig> | null = null;

/** Resolved once per page load (retried if an earlier attempt failed before login). */
export function getAgentRuntimeConfig(): Promise<AgentRuntimeConfig> {
  if (!cachedConfig) {
    cachedConfig = loadRuntimeConfig().then((config) => {
      if (config.warning) cachedConfig = null;
      return config;
    });
  }
  return cachedConfig;
}

export function resetAgentRuntimeConfigForTests(): void {
  cachedConfig = null;
}

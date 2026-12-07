export type AgentRuntime = "opencode";

/**
 * Which engine executes agent turns.
 * After I7 only OpenCode through the control plane (`apps/api`) remains.
 * Unset means `opencode`. Any other value (including retired `legacy`) is a
 * configuration error and fails closed.
 */
export function getAgentRuntime(value: string | undefined = process.env.AGENT_RUNTIME): AgentRuntime {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "opencode") return "opencode";
  throw new Error(`AGENT_RUNTIME must be "opencode", got "${value}"`);
}

export function isOpencodeRuntime(): boolean {
  return getAgentRuntime() === "opencode";
}

export type AgentRuntime = "legacy" | "opencode";

/**
 * Which engine executes agent turns.
 * - `legacy`: the in-process AI SDK loop in `src/app/api/agent`.
 * - `opencode`: OpenCode through the control plane (`apps/api`).
 * Unset means `legacy`. Any other value is a configuration error and is
 * reported instead of being silently treated as one of the engines.
 */
export function getAgentRuntime(value: string | undefined = process.env.AGENT_RUNTIME): AgentRuntime {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "legacy") return "legacy";
  if (normalized === "opencode") return "opencode";
  throw new Error(`AGENT_RUNTIME must be "legacy" or "opencode", got "${value}"`);
}

export function isOpencodeRuntime(): boolean {
  return getAgentRuntime() === "opencode";
}

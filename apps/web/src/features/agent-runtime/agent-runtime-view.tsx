import { useTranslations } from "@/i18n";
import { useAgentRuntimeContext } from "./agent-runtime-context";
import { OpenCodeRuntime } from "./open-code-runtime";
import { RuntimeStatePanel } from "./runtime-state-panel";

interface AgentRuntimeViewProps {
  workspaceId: string;
  sessionId: string;
  /** Switches the rail to another session; the quota card uses it to name the busy ones. */
  onSelectSession?: (sessionId: string) => void;
  /** First-question auto-title forwarded to the chat. */
  onFirstPrompt?: (text: string) => void;
  /** Open an agent-produced artifact in the right-hand preview panel. */
  onOpenPreview?: (path: string) => void;
  /** Override native chat vs official #opencode-slot mount. */
  useNativeChat?: boolean;
  /** The control plane refused this session (e.g. deleted elsewhere); the shell refreshes the rail. */
  onSessionGone?: (sessionId: string) => void;
  onExecutingChange?: (executing: boolean) => void;
  onBindStop?: (stop: (() => Promise<void>) | null) => void;
  initialPrompt?: string;
  onInitialPromptConsumed?: () => void;
}

/**
 * The Agent surface of the workspace shell. After I7 only OpenCode remains:
 * the official App is mounted in `#opencode-slot`. Chat rendering itself is
 * never done here.
 */
export function AgentRuntimeView({ workspaceId, sessionId, onSelectSession, onFirstPrompt, onOpenPreview, onSessionGone, useNativeChat, onExecutingChange, onBindStop, initialPrompt, onInitialPromptConsumed }: AgentRuntimeViewProps) {
  const t = useTranslations("agentRuntime");
  const { config } = useAgentRuntimeContext();

  if (!config) {
    return <RuntimeStatePanel kind="busy" title={t("resolvingTitle")} />;
  }

  // One runtime state machine per session: switching sessions starts clean.
  return <OpenCodeRuntime key={`${workspaceId}:${sessionId}`} workspaceId={workspaceId} sessionId={sessionId} onSelectSession={onSelectSession} onFirstPrompt={onFirstPrompt} onOpenPreview={onOpenPreview} onSessionGone={onSessionGone} useNativeChat={useNativeChat} onExecutingChange={onExecutingChange} onBindStop={onBindStop} initialPrompt={initialPrompt} onInitialPromptConsumed={onInitialPromptConsumed} />;
}

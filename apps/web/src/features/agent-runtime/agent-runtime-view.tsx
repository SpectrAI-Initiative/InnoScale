import { useAgentRuntimeContext } from "./agent-runtime-context";
import { OpenCodeRuntime } from "./open-code-runtime";

interface AgentRuntimeViewProps {
  workspaceId: string;
  sessionId: string;
  /** Product conversation title, used to avoid showing first-time welcome on titled empty sessions. */
  sessionName?: string;
  /** Per-user storage scope for persisting unsent composer drafts. */
  storageScope?: string | null;
  /** Switches the rail to another session; the quota card uses it to name the busy ones. */
  onSelectSession?: (sessionId: string) => void;
  /** Opens a session that lives in another workspace. */
  onOpenElsewhere?: (workspaceId: string, productSessionId: string) => void;
  /** First-question auto-title forwarded to the chat. */
  onFirstPrompt?: (text: string, productSessionId?: string) => void;
  /** Open an agent-produced artifact in the right-hand preview panel. */
  onOpenPreview?: (path: string) => void;
  onExecutingChange?: (executing: boolean) => void;
  onBindStop?: (stop: (() => Promise<void>) | null) => void;
  /** Override native chat vs official #opencode-slot mount. */
  useNativeChat?: boolean;
}

/**
 * The Agent surface of the workspace shell. After I7 only OpenCode remains:
 * the official App is mounted in `#opencode-slot`. Chat rendering itself is
 * never done here.
 */
export function AgentRuntimeView({ workspaceId, sessionId, sessionName, storageScope, onSelectSession, onOpenElsewhere, onFirstPrompt, onOpenPreview, onExecutingChange, onBindStop, useNativeChat }: AgentRuntimeViewProps) {
  const { config } = useAgentRuntimeContext();

  if (!config) {
    return (
      <div className="oc-chat oc-chat-blank-wait" role="status" aria-live="polite" data-testid="chat-loading-ellipsis">
        <span className="oc-chat-typing" aria-label="…"><span /><span /><span /></span>
      </div>
    );
  }

  // One runtime state machine per session: switching sessions starts clean.
  return <OpenCodeRuntime key={`${workspaceId}:${sessionId}`} workspaceId={workspaceId} sessionId={sessionId} sessionName={sessionName} storageScope={storageScope} onSelectSession={onSelectSession} onOpenElsewhere={onOpenElsewhere} onFirstPrompt={onFirstPrompt} onOpenPreview={onOpenPreview} onExecutingChange={onExecutingChange} onBindStop={onBindStop} useNativeChat={useNativeChat} />;
}

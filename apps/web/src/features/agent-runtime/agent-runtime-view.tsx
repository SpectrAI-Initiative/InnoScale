import { useTranslations } from "@/i18n";
import { useAgentRuntimeContext } from "./agent-runtime-context";
import { OpenCodeRuntime } from "./open-code-runtime";
import { RuntimeStatePanel } from "./runtime-state-panel";
import { RuntimeStatusBar } from "./runtime-status-bar";

interface AgentRuntimeViewProps {
  workspaceId: string;
  sessionId: string;
  /** Switches the rail to another session; the quota card uses it to name the busy ones. */
  onSelectSession?: (sessionId: string) => void;
}

/**
 * The Agent surface of the workspace shell. It follows AGENT_RUNTIME:
 *   legacy   the Next app still runs conversations; this view only says so.
 *   opencode the official OpenCode App is mounted in `#opencode-slot`.
 * Chat rendering itself is never done here.
 */
export function AgentRuntimeView({ workspaceId, sessionId, onSelectSession }: AgentRuntimeViewProps) {
  const t = useTranslations("agentRuntime");
  const { config } = useAgentRuntimeContext();

  if (!config) {
    return <RuntimeStatePanel kind="busy" title={t("resolvingTitle")} />;
  }

  if (config.agentRuntime === "legacy") {
    const legacyAppUrl = config.legacyAppUrl?.replace(/\/+$/, "") || null;
    const legacyHref = legacyAppUrl
      ? `${legacyAppUrl}/workspace/${encodeURIComponent(workspaceId)}`
      : null;
    return (
      <div className="flex h-full min-w-0 flex-col overflow-hidden font-sans" data-testid="agent-runtime" data-agent-status="legacy">
        <RuntimeStatePanel
          kind="notice"
          title={t("legacyTitle")}
          body={t("legacyBody")}
          action={legacyHref ? { label: t("legacyLink"), href: legacyHref } : undefined}
        />
        <RuntimeStatusBar
          mode="legacy"
          runtimePin={null}
          appPin={null}
          gatewayUrl={config.opencodeGatewayBaseUrl}
          opencodeSessionId={null}
          warning={config.warning}
        />
      </div>
    );
  }

  // One runtime state machine per session: switching sessions starts clean.
  return <OpenCodeRuntime key={`${workspaceId}:${sessionId}`} workspaceId={workspaceId} sessionId={sessionId} onSelectSession={onSelectSession} />;
}

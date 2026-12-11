import type { AgentBillingInfo } from "@/api/opencode-runtime";
import type { AgentRuntimeMode } from "@/api/runtime-config";
import { useTranslations } from "@/i18n";

interface RuntimeStatusBarProps {
  mode: AgentRuntimeMode;
  runtimePin: string | null;
  appPin: string | null;
  gatewayUrl: string | null;
  opencodeSessionId: string | null;
  /** The runtime state the control plane last reported. */
  liveState?: "ready" | "starting" | "restoring" | "cold" | "failed" | null;
  /** Shown as a badge when Billing suspended or refused the account. */
  billing?: AgentBillingInfo | null;
  /** Shown when the control plane config could not be used and build-time values are active. */
  warning?: string | null;
}

const STATE_KEYS = {
  ready: "stateReady",
  starting: "stateStarting",
  restoring: "stateRestoring",
  cold: "stateCold",
  failed: "stateFailed",
} as const;

/**
 * Shows which runtime and which pin the Agent area is on. Gate I3 reads the pin
 * from here (and from `#opencode-slot[data-runtime-pin]`) and compares it with
 * `resource/opencode/pins/active.json` and the runtime image tag.
 */
export function RuntimeStatusBar({
  mode,
  runtimePin,
  appPin,
  gatewayUrl,
  opencodeSessionId,
  liveState,
  billing,
  warning,
}: RuntimeStatusBarProps) {
  const t = useTranslations("agentRuntime");
  const label = !runtimePin
    ? t("modeOpenCode")
    : appPin && appPin !== runtimePin
      ? t("modePinMismatch", { runtimePin, appPin })
      : t("modeBadge", { pin: runtimePin });
  const debug = t("debugTitle", {
    runtimePin: runtimePin ?? "—",
    appPin: appPin ?? "—",
    gateway: gatewayUrl ?? "—",
    session: opencodeSessionId ?? "—",
  });

  return (
    <footer
      className="flex h-7 shrink-0 items-center gap-3 overflow-hidden border-t border-border px-3 text-[11px] text-muted-foreground"
      data-testid="agent-runtime-bar"
      data-agent-runtime={mode}
      data-runtime-pin={runtimePin ?? undefined}
      data-app-pin={appPin ?? undefined}
      data-live-state={liveState ?? undefined}
    >
      <span className="rounded-full border border-border px-2 font-mono leading-4" title={debug}>
        {label}
      </span>
      {mode === "opencode" && liveState && (
        <span className="flex items-center gap-1.5" data-testid="agent-runtime-state">
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{
              background:
                liveState === "ready"
                  ? "var(--chart-2, #22c55e)"
                  : liveState === "failed"
                    ? "var(--destructive)"
                    : "var(--chart-1, #f59e0b)",
            }}
            aria-hidden="true"
          />
          {t(STATE_KEYS[liveState])}
        </span>
      )}
      {billing && (
        <span className="rounded-full bg-destructive/10 px-2 leading-4 text-destructive" data-testid="agent-runtime-billing">
          {billing.reason === "account_suspended" ? t("billingAccountSuspendedBadge") : t("billingBadge")}
        </span>
      )}
      {warning && (
        <span className="truncate text-destructive" title={warning}>
          {t("configWarning")}
        </span>
      )}
    </footer>
  );
}

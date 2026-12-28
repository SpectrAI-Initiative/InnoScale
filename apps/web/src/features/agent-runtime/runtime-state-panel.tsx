import type { ReactNode } from "react";
import { Link } from "react-router";
import { AlertCircle, Info, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslations } from "@/i18n";
import type { UiButtonActionId } from "@/lib/telemetry/actions";
import "./runtime-state-panel.css";

export interface RuntimePanelAction {
  label: string;
  onClick?: () => void;
  /** In-app destination, navigated without reloading the page. */
  linkTo?: string;
  /** Full URL for an external destination. */
  href?: string;
  trackId?: UiButtonActionId;
  trackTargetId?: string;
}

interface RuntimeStatePanelProps {
  kind: "busy" | "error" | "notice";
  title: string;
  body?: ReactNode;
  /** Seconds since the current runtime call began; shown by busy panels. */
  elapsedSeconds?: number;
  /** Extra line from the control plane while a sandbox starts or restores. */
  progress?: string | null;
  /** Technical reason, folded under a disclosure so users are not faced with a stack of text. */
  detail?: string | null;
  action?: RuntimePanelAction;
  /**
   * Host boot / restore scene: rings + host glyph instead of a plain spinner.
   * Only meaningful with kind="busy".
   */
  scene?: "default" | "host";
}

export function HostBootMotion() {
  return (
    <div className="runtime-host-boot" aria-hidden="true" data-testid="runtime-host-boot">
      <span className="runtime-host-boot-ring" />
      <span className="runtime-host-boot-ring" />
      <span className="runtime-host-boot-core" />
      <span className="runtime-host-boot-mark" />
    </div>
  );
}

/**
 * Everything the Agent area shows while the official App is not mounted:
 * preparation, quota and Billing refusals, failures.
 */
export function RuntimeStatePanel({
  kind,
  title,
  body,
  elapsedSeconds,
  progress,
  detail,
  action,
  scene = "default",
}: RuntimeStatePanelProps) {
  const t = useTranslations("agentRuntime");
  const hostScene = kind === "busy" && scene === "host";
  const Icon = kind === "busy" ? Loader2 : kind === "error" ? AlertCircle : Info;

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6" data-testid="agent-runtime-panel" data-kind={kind} data-scene={scene}>
      <div
        className={`w-full max-w-md rounded-xl border border-border bg-card p-6 text-center text-card-foreground shadow-sm${hostScene ? " runtime-host-boot-panel" : ""}`}
        role={kind === "busy" ? "status" : "alert"}
        aria-live={kind === "busy" ? "polite" : undefined}
      >
        {hostScene ? (
          <HostBootMotion />
        ) : (
          <Icon
            className={`mx-auto h-6 w-6 ${kind === "busy" ? "animate-spin text-muted-foreground" : kind === "error" ? "text-destructive" : "text-muted-foreground"}`}
            aria-hidden="true"
          />
        )}
        <h2 className={`mt-4 text-base font-semibold${hostScene ? " runtime-host-boot-title" : ""}`}>{title}</h2>
        {body && <p className={`mt-2 text-sm text-muted-foreground${hostScene ? " runtime-host-boot-body" : ""}`}>{body}</p>}
        {progress && <p className="mt-2 text-xs text-muted-foreground">{progress}</p>}
        {typeof elapsedSeconds === "number" && (
          <p className="mt-3 text-xs tabular-nums text-muted-foreground">{t("elapsed", { seconds: elapsedSeconds })}</p>
        )}
        {detail && (
          <details className="mt-4 text-left">
            <summary className="cursor-pointer text-xs text-muted-foreground">{t("detailLabel")}</summary>
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs text-muted-foreground">
              {detail}
            </pre>
          </details>
        )}
        {action && (
          <div className="mt-5 flex justify-center">
            {action.linkTo ? (
              <Button asChild variant="outline" size="sm">
                <Link
                  to={action.linkTo}
                  data-track-id={action.trackId}
                  data-track-zone={action.trackId ? "runtime" : undefined}
                  data-track-target-id={action.trackTargetId}
                >
                  {action.label}
                </Link>
              </Button>
            ) : action.href ? (
              <Button asChild variant="outline" size="sm">
                <a
                  href={action.href}
                  data-track-id={action.trackId}
                  data-track-zone={action.trackId ? "runtime" : undefined}
                  data-track-target-id={action.trackTargetId}
                >
                  {action.label}
                </a>
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                data-track-id={action.trackId}
                data-track-zone={action.trackId ? "runtime" : undefined}
                data-track-target-id={action.trackTargetId}
                onClick={action.onClick}
              >
                {action.label}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

import type { ReactNode } from "react";
import { Link } from "react-router";
import { AlertCircle, Info, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslations } from "@/i18n";
import "./runtime-state-panel.css";

export interface RuntimePanelAction {
  label: string;
  onClick?: () => void;
  /** In-app destination, navigated without reloading the page. */
  linkTo?: string;
  /** Full URL for an external destination. */
  href?: string;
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
  /** Optional secondary button (e.g. dismiss error to view cold history, U66). */
  secondaryAction?: RuntimePanelAction;
  /** `inline` renders as a compact footer card beneath read-only history (U66). */
  variant?: "full" | "inline";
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
  secondaryAction,
  variant = "full",
  scene = "default",
}: RuntimeStatePanelProps) {
  const t = useTranslations("agentRuntime");
  const hostScene = kind === "busy" && scene === "host";
  const inline = variant === "inline";
  const Icon = kind === "busy" ? Loader2 : kind === "error" ? AlertCircle : Info;

  return (
    <div
      className={inline ? "w-full" : "flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"}
      data-testid="agent-runtime-panel"
      data-kind={kind}
      data-scene={scene}
      data-variant={variant}
    >
      <div
        className={
          inline
            ? "w-full rounded-xl border border-border bg-card p-4 text-left text-card-foreground shadow-sm"
            : `w-full max-w-md rounded-xl border border-border bg-card p-6 text-center text-card-foreground shadow-sm${hostScene ? " runtime-host-boot-panel" : ""}`
        }
        role={kind === "busy" ? "status" : "alert"}
        aria-live={kind === "busy" ? "polite" : undefined}
      >
        {inline ? (
          <div className="flex items-start gap-3">
            <Icon
              className={`mt-0.5 h-5 w-5 shrink-0 ${kind === "busy" ? "animate-spin text-muted-foreground" : kind === "error" ? "text-destructive" : "text-muted-foreground"}`}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold leading-snug">{title}</h2>
              {body && <p className="mt-1 text-xs text-muted-foreground">{body}</p>}
              {progress && <p className="mt-1 text-xs text-muted-foreground">{progress}</p>}
            </div>
          </div>
        ) : (
          <>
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
          </>
        )}
        {detail && (
          <details className={inline ? "mt-3 text-left" : "mt-4 text-left"}>
            <summary className="cursor-pointer text-xs text-muted-foreground">{t("detailLabel")}</summary>
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs text-muted-foreground">
              {detail}
            </pre>
          </details>
        )}
        {(action || secondaryAction) && (
          <div className={inline ? "mt-3 flex flex-wrap justify-end gap-2" : "mt-5 flex justify-center gap-2"}>
            {secondaryAction && (
              <Button variant="ghost" size="sm" onClick={secondaryAction.onClick}>
                {secondaryAction.label}
              </Button>
            )}
            {action && (
              action.linkTo ? (
                <Button asChild variant="outline" size="sm">
                  <Link to={action.linkTo}>{action.label}</Link>
                </Button>
              ) : action.href ? (
                <Button asChild variant="outline" size="sm">
                  <a href={action.href}>{action.label}</a>
                </Button>
              ) : (
                <Button variant="outline" size="sm" onClick={action.onClick}>
                  {action.label}
                </Button>
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}

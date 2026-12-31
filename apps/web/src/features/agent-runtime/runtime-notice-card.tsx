import type { ReactNode } from "react";
import { Link } from "react-router";
import { AlertCircle, Info, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslations } from "@/i18n";
import type { RuntimePanelAction } from "./runtime-state-panel";

interface RuntimeNoticeCardProps {
  kind: "error" | "notice" | "billing";
  title: string;
  /** One line right under the title, e.g. how long the account has been in arrears. */
  lead?: ReactNode;
  body?: ReactNode;
  /** The facts the card lists, as `<NoticeRow>` elements. */
  children?: ReactNode;
  /** Technical reason, folded under a disclosure so users are not faced with a stack of text. */
  detail?: string | null;
  actions: RuntimePanelAction[];
  /** `inline` renders a compact footer card beneath read-only L1 history (U66). */
  variant?: "full" | "inline";
}

/**
 * The richer sibling of `RuntimeStatePanel`: same place in the Agent area,
 * but with the facts a decision needs (Billing state, who holds the sandboxes).
 * Everything the Agent area shows while the official App is not mounted is one of the two.
 */
export function RuntimeNoticeCard({ kind, title, lead, body, children, detail, actions, variant = "full" }: RuntimeNoticeCardProps) {
  const t = useTranslations("agentRuntime");
  const Icon = kind === "error" ? AlertCircle : kind === "billing" ? Wallet : Info;
  const inline = variant === "inline";

  return (
    <div
      className={inline ? "w-full" : "flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"}
      data-testid="agent-runtime-card"
      data-kind={kind}
      data-variant={variant}
    >
      <div
        className={
          inline
            ? "w-full rounded-xl border border-border bg-card p-4 text-left text-card-foreground shadow-sm"
            : "w-full max-w-md rounded-xl border border-border bg-card p-6 text-left text-card-foreground shadow-sm"
        }
        role={kind === "notice" ? "status" : "alert"}
      >
        <div className="flex items-start gap-3">
          <Icon className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold leading-snug">{title}</h2>
            {lead && <p className="mt-1 text-sm font-medium tabular-nums text-destructive" data-testid="agent-runtime-lead">{lead}</p>}
            {body && <p className="mt-2 text-sm text-muted-foreground">{body}</p>}
          </div>
        </div>
        {children && <dl className="mt-4 flex flex-col gap-2 text-sm">{children}</dl>}
        {detail && (
          <details className="mt-4">
            <summary className="cursor-pointer text-xs text-muted-foreground">{t("detailLabel")}</summary>
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs text-muted-foreground">
              {detail}
            </pre>
          </details>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {actions.map((action) =>
            action.linkTo ? (
              <Button key={action.label} asChild variant="outline" size="sm">
                <Link to={action.linkTo}>{action.label}</Link>
              </Button>
            ) : action.href ? (
              <Button key={action.label} asChild variant="outline" size="sm">
                <a href={action.href}>{action.label}</a>
              </Button>
            ) : (
              <Button key={action.label} variant="outline" size="sm" onClick={action.onClick}>
                {action.label}
              </Button>
            ),
          )}
        </div>
      </div>
    </div>
  );
}

/** A labelled fact of a notice card: term on the left, value on the right. */
export function NoticeRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words tabular-nums sm:text-right">
        {children}
        {hint && <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{hint}</span>}
      </dd>
    </div>
  );
}

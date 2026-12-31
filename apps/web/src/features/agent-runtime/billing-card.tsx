import { useEffect, useState } from "react";
import type { AgentBillingInfo } from "@/api/opencode-runtime";
import { useFormatter, useTranslations } from "@/i18n";
import { buildWorkspaceHref } from "@/lib/shell/surface";
import { arrearsParts } from "./billing-duration";
import { NoticeRow, RuntimeNoticeCard } from "./runtime-notice-card";
import type { RuntimePanelAction } from "./runtime-state-panel";

interface BillingCardProps {
  /** What Billing said, when the control plane forwarded it. */
  billing: AgentBillingInfo | null;
  /** The App was mounted when the refusal arrived: the conversation was cut off. */
  interrupted: boolean;
  workspaceId: string;
  /** Asks the control plane to ensure the sandbox again, for after Billing was settled. */
  onRetry: () => void;
  /** Dismisses the refusal card to return to the read-only cold view (U66). */
  onDismiss?: () => void;
  /** `inline` renders as a compact footer card beneath read-only history (U66). */
  variant?: "full" | "inline";
}

function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * E3: the frontend shows a Billing refusal. With Billing's details it says
 * since when the account is in arrears and what is at stake; without them it
 * still says what to do.
 */
export function BillingCard({ billing, interrupted, workspaceId, onRetry, onDismiss, variant = "full" }: BillingCardProps) {
  const t = useTranslations("agentRuntime");
  const format = useFormatter();
  const now = useMinuteClock();
  const suspended = billing?.status === "suspended";
  // An administrator's suspension, not arrears: there is nothing to top up and no arrears to count.
  const accountSuspended = billing?.reason === "account_suspended";

  const duration = (() => {
    if (!billing?.since) return null;
    const parts = arrearsParts(billing.since, now);
    if (parts.days > 0) return t("arrearsDayHour", { days: parts.days, hours: parts.hours });
    if (parts.hours > 0) return t("arrearsHourMinute", { hours: parts.hours, minutes: parts.minutes });
    return t("arrearsMinute", { minutes: Math.max(1, parts.minutes) });
  })();

  const settingsHref = buildWorkspaceHref(workspaceId, { view: "settings", researchSessionId: null, intake: false, previewPath: null });
  const recharge = billing?.rechargeUrl;
  const actions: RuntimePanelAction[] = [];
  if (recharge && recharge !== settingsHref) {
    actions.push(recharge.startsWith("/") ? { label: t("billingRecharge"), linkTo: recharge } : { label: t("billingRecharge"), href: recharge });
  }
  if (onDismiss) actions.push({ label: "查看历史", onClick: onDismiss });
  if (!recharge || recharge === settingsHref) actions.push({ label: t("billingAction"), linkTo: settingsHref });
  actions.push({ label: suspended || interrupted ? t("billingSettled") : t("retry"), onClick: onRetry });

  const date = (value: string) => format.dateTime(new Date(value), { dateStyle: "medium", timeStyle: "short" });

  if (accountSuspended) {
    return (
      <RuntimeNoticeCard
        kind="billing"
        variant={variant}
        title={t("billingAccountSuspendedTitle")}
        body={t("billingAccountSuspendedBody")}
        actions={[
          ...(onDismiss ? [{ label: "查看历史", onClick: onDismiss }] : []),
          { label: t("retry"), onClick: onRetry },
        ]}
      >
        {billing?.since && <NoticeRow label={t("billingAccountSuspendedSince")}>{date(billing.since)}</NoticeRow>}
      </RuntimeNoticeCard>
    );
  }

  return (
    <RuntimeNoticeCard
      kind="billing"
      variant={variant}
      title={suspended ? t("billingSuspendedTitle") : t("billingTitle")}
      lead={suspended && duration ? t("billingArrearsFor", { duration }) : undefined}
      body={interrupted ? t("billingInterruptedBody") : t("billingBody")}
      detail={billing?.reason ? t("billingReason", { reason: billing.reason }) : null}
      actions={actions}
    >
      {billing?.since && <NoticeRow label={t("billingSince")}>{date(billing.since)}</NoticeRow>}
      {billing?.balance !== null && billing?.balance !== undefined && (
        <NoticeRow label={t("billingBalance")}>
          {billing.currency ? `${billing.currency} ${billing.balance}` : billing.balance}
        </NoticeRow>
      )}
      {billing?.retainedUntil && (
        <NoticeRow label={t("billingRetainedUntil")} hint={t("billingRetainedHint")}>
          {date(billing.retainedUntil)}
        </NoticeRow>
      )}
    </RuntimeNoticeCard>
  );
}

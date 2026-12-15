import type { AgentQuotaInfo } from "@/api/opencode-runtime";
import { useTranslations } from "@/i18n";
import { NoticeRow, RuntimeNoticeCard } from "./runtime-notice-card";
import type { RuntimePanelAction } from "./runtime-state-panel";

interface QuotaCardProps {
  /** Who holds the sandboxes, when the Broker said. */
  quota: AgentQuotaInfo | null;
  /** The App was mounted when the refusal arrived. */
  interrupted: boolean;
  /** Switches the rail to a session, for the user to finish it there. */
  onSelectSession?: (sessionId: string) => void;
  onRetry: () => void;
}

/** E3 / F10: the third concurrent sandbox is refused and the copy is readable. */
export function QuotaCard({ quota, interrupted, onSelectSession, onRetry }: QuotaCardProps) {
  const t = useTranslations("agentRuntime");
  const actions: RuntimePanelAction[] = [{ label: t("retry"), onClick: onRetry, trackId: "runtime.retry" }];

  return (
    <RuntimeNoticeCard kind="error" title={t("quotaTitle")} body={interrupted ? t("quotaInterruptedBody") : t("quotaBody")} actions={actions}>
      {quota && quota.active.length > 0 && (
        <NoticeRow label={t("quotaActive", { limit: quota.limit })}>
          <ul className="flex flex-col gap-1 sm:items-end">
            {quota.active.map((session) => (
              <li key={session.productSessionId}>
                {onSelectSession ? (
                  <button
                    type="button"
                    className="rounded px-1 text-primary underline-offset-2 hover:underline"
                    data-track-id="runtime.quota.switch_session"
                    data-track-zone="runtime"
                    data-track-target-id={session.productSessionId}
                    onClick={() => onSelectSession(session.productSessionId)}
                  >
                    {t("quotaOpenSession", { name: session.name })}
                  </button>
                ) : (
                  session.name
                )}
              </li>
            ))}
          </ul>
        </NoticeRow>
      )}
    </RuntimeNoticeCard>
  );
}

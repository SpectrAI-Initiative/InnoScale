import { useState } from "react";
import { releaseSandboxSession, type AgentQuotaInfo } from "@/api/opencode-runtime";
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
  /** Releases a busy sandbox directly so the user can retry without switching first. */
  onReleaseSession?: (sessionId: string) => Promise<void>;
  onRetry: () => void;
}

/** E3 / F10: the third concurrent sandbox is refused and the copy is readable. */
export function QuotaCard({ quota, interrupted, onSelectSession, onReleaseSession, onRetry }: QuotaCardProps) {
  const t = useTranslations("agentRuntime");
  const [releasingId, setReleasingId] = useState<string | null>(null);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const actions: RuntimePanelAction[] = [{ label: t("retry"), onClick: onRetry }];

  const stopAndContinue = async (productSessionId: string) => {
    if (releasingId) return;
    setReleasingId(productSessionId);
    setReleaseError(null);
    try {
      await (onReleaseSession ?? releaseSandboxSession)(productSessionId);
      setReleasingId(null);
      onRetry();
    } catch {
      setReleasingId(null);
      setReleaseError(t("quotaReleaseFailed"));
    }
  };

  return (
    <RuntimeNoticeCard kind="error" title={t("quotaTitle")} body={interrupted ? t("quotaInterruptedBody") : t("quotaBody")} actions={actions}>
      {quota && quota.active.length > 0 && (
        <NoticeRow label={t("quotaActive", { limit: quota.limit })}>
          <ul className="flex flex-col gap-1.5 sm:items-end">
            {quota.active.map((session) => (
              <li key={session.productSessionId} className="flex flex-wrap items-center justify-end gap-2">
                {onSelectSession ? (
                  <button
                    type="button"
                    className="rounded px-1 text-primary underline-offset-2 hover:underline"
                    onClick={() => onSelectSession(session.productSessionId)}
                  >
                    {t("quotaOpenSession", { name: session.name })}
                  </button>
                ) : (
                  <span>{session.name}</span>
                )}
                <button
                  type="button"
                  className="rounded border border-border px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                  disabled={releasingId !== null}
                  data-testid={`quota-release-${session.productSessionId}`}
                  onClick={() => void stopAndContinue(session.productSessionId)}
                >
                  {releasingId === session.productSessionId ? t("quotaReleasing") : t("quotaReleaseAndContinue")}
                </button>
              </li>
            ))}
          </ul>
          {releaseError && (
            <p className="mt-1.5 text-xs text-destructive" role="alert">
              {releaseError}
            </p>
          )}
        </NoticeRow>
      )}
    </RuntimeNoticeCard>
  );
}

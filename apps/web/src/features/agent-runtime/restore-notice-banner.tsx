import { useState } from "react";
import { useTranslations } from "@/i18n";

interface RestoreNoticeBannerProps {
  /** What the control plane says was not restored. */
  notice: string | null;
}

/**
 * Shown above the conversation when the sandbox was started without the state
 * of its last checkpoint: the session is usable, but the environment the
 * earlier turns ran in is gone. It stays until the user dismisses it or the
 * sandbox is replaced.
 */
export function RestoreNoticeBanner({ notice }: RestoreNoticeBannerProps) {
  const t = useTranslations("agentRuntime");
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (dismissed !== null && dismissed === (notice ?? "")) return null;
  return (
    <div
      className="flex shrink-0 items-start gap-3 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
      role="status"
      data-testid="agent-restore-notice"
    >
      <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        {t("restoreNoticeBody")}
        {notice ? <span className="mt-1 block break-words opacity-80">{notice}</span> : null}
      </span>
      <button
        type="button"
        className="shrink-0 rounded px-2 py-1 font-medium hover:bg-amber-500/20 focus-visible:outline-2 focus-visible:outline-amber-500"
        onClick={() => setDismissed(notice ?? "")}
      >
        {t("restoreNoticeDismiss")}
      </button>
    </div>
  );
}

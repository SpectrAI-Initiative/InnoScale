import { useTranslations } from "@/i18n";

interface ConnectionBannerProps {
  reason: "offline" | "control-plane";
}

/**
 * Shown above the App while it stays mounted: the browser lost the network, or
 * the control plane stopped answering. The App keeps running; only the shell
 * can no longer vouch for the runtime.
 */
export function ConnectionBanner({ reason }: ConnectionBannerProps) {
  const t = useTranslations("agentRuntime");
  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200"
      role="status"
      data-testid="agent-connection-banner"
      data-reason={reason}
    >
      <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500" aria-hidden="true" />
      <span className="truncate">{reason === "offline" ? t("bannerOffline") : t("bannerControlPlane")}</span>
    </div>
  );
}

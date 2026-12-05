import { useEffect, useRef } from "react";
import { useTranslations } from "@/i18n";
import { RuntimeNoticeCard } from "./runtime-notice-card";

interface GatewayUnavailableProps {
  /** Hides the notice and lets the App try the Gateway again. */
  onRetry: () => void;
}

/**
 * The App's own requests to the Gateway stopped being answered. Left alone,
 * the official App would sit on its own "unreachable" screen; the shell says
 * what it knows instead. A modal dialog lives in the top layer, so it also
 * covers the popovers the App portals to <body> in the module format.
 */
export function GatewayUnavailable({ onRetry }: GatewayUnavailableProps) {
  const t = useTranslations("agentRuntime");
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    // Not every environment implements the top layer; an open dialog still covers the slot.
    if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
    else if (!dialog.open) dialog.setAttribute("open", "");
    return () => {
      if (typeof dialog.close === "function" && dialog.open) dialog.close();
      else dialog.removeAttribute("open");
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="m-auto w-full max-w-md rounded-xl border border-border bg-card p-0 text-card-foreground shadow-xl backdrop:bg-black/50"
      aria-label={t("gatewayLostTitle")}
      data-testid="agent-gateway-lost"
      onCancel={(event) => event.preventDefault()}
    >
      <RuntimeNoticeCard
        kind="notice"
        title={t("gatewayLostTitle")}
        body={t("gatewayLostBody")}
        actions={[{ label: t("gatewayRetry"), onClick: onRetry }]}
      />
    </dialog>
  );
}

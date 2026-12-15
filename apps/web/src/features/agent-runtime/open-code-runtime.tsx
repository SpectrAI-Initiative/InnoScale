import { useEffect, type ReactNode } from "react";
import { useLocation } from "react-router";
import { useTheme } from "next-themes";
import { AGENT_RUNTIME_TIMEOUT_MS } from "@/api/opencode-runtime";
import { useLocale, useTranslations } from "@/i18n";
import { beginReauthentication } from "@/lib/auth/reauth";
import { clearTelemetryRuntimeContext, setTelemetryRuntimeContext } from "@/lib/telemetry/context";
import { useAgentRuntimeContext } from "./agent-runtime-context";
import { BillingCard } from "./billing-card";
import { isSupportedLocale, type AppLocale, type AppTheme } from "./opencode/bridge";
import { ConnectionBanner } from "./connection-banner";
import { GatewayUnavailable } from "./gateway-unavailable";
import { OpenCodeSlot } from "./open-code-slot";
import { appManifestUrl } from "./opencode/load-opencode-app";
import { GATEWAY_FAILURE_THRESHOLD, UNREACHABLE_CHECK_THRESHOLD } from "./runtime-reducer";
import { QuotaCard } from "./quota-card";
import { RuntimeStatePanel, type RuntimePanelAction } from "./runtime-state-panel";
import { RuntimeStatusBar } from "./runtime-status-bar";
import { useAgentRuntime } from "./use-agent-runtime";

interface OpenCodeRuntimeProps {
  workspaceId: string;
  sessionId: string;
  /** Switches the rail to another session; the quota card uses it to name the busy ones. */
  onSelectSession?: (sessionId: string) => void;
}

/**
 * Agent area when AGENT_RUNTIME=opencode: asks the control plane for the
 * session's runtime and mounts the official OpenCode App once it is ready.
 * While the App is mounted the shell keeps watching the runtime, so a sandbox
 * that is recycled, suspended or lost is shown here and not left to the App.
 */
export function OpenCodeRuntime({ workspaceId, sessionId, onSelectSession }: OpenCodeRuntimeProps) {
  const t = useTranslations("agentRuntime");
  const { config, runtimeApi, appLoader } = useAgentRuntimeContext();
  const runtime = useAgentRuntime({ workspaceId, sessionId, runtimeApi, appLoader });
  const location = useLocation();
  const { resolvedTheme } = useTheme();
  const activeLocale = useLocale();
  const theme: AppTheme = resolvedTheme === "dark" ? "dark" : "light";
  const locale: AppLocale = isSupportedLocale(activeLocale) ? activeLocale : "en";
  const unauthorized = runtime.status === "unauthorized";

  useEffect(() => {
    if (!unauthorized) return;
    // The app session ended mid-use: go through the login entry and come back to this session.
    beginReauthentication(location.pathname + location.search);
  }, [unauthorized, location.pathname, location.search]);

  const runtimePin = runtime.info?.runtimePin ?? null;
  const opencodeSessionId = runtime.info?.opencodeSessionId ?? "";
  useEffect(() => {
    setTelemetryRuntimeContext({
      opencodeSessionId,
      runtimePin: runtimePin ?? "",
    });
    return () => clearTelemetryRuntimeContext();
  }, [opencodeSessionId, runtimePin]);

  if (!config) return null;

  const elapsedSeconds = Math.floor(runtime.elapsedMs / 1000);
  const retryAction = (): RuntimePanelAction => ({
    label: t("retry"),
    onClick: runtime.retry,
    trackId: "runtime.retry",
  });
  const appPin = runtime.appPin;
  const gatewayUrl = runtime.info?.gatewayBaseUrl ?? config.opencodeGatewayBaseUrl;

  let content: ReactNode;
  if (runtime.pinMismatch) {
    content = (
      <RuntimeStatePanel
        kind="error"
        title={t("pinMismatchTitle")}
        body={t("pinMismatchBody", { runtimePin: runtimePin ?? "—", appPin: appPin ?? "—" })}
        action={retryAction()}
      />
    );
  } else {
    switch (runtime.status) {
      case "resolving":
        content = <RuntimeStatePanel kind="busy" title={t("resolvingTitle")} elapsedSeconds={elapsedSeconds} />;
        break;
      case "starting":
      case "restoring":
        content = (
          <RuntimeStatePanel
            kind="busy"
            title={t(runtime.status === "starting" ? "startingTitle" : "restoringTitle")}
            body={runtime.interrupted ? t("resumingInterruptedBody") : runtime.status === "starting" ? t("startingBody") : undefined}
            progress={runtime.progress}
            elapsedSeconds={elapsedSeconds}
          />
        );
        break;
      case "ready":
        content = runtime.app && runtime.info?.opencodeSessionId ? (
          <OpenCodeSlot
            app={runtime.app}
            serverUrl={gatewayUrl}
            sessionId={runtime.info.opencodeSessionId}
            // The route's session is the product session the Gateway knows the binding by.
            productSessionId={sessionId}
            runtimePin={runtimePin ?? ""}
            theme={theme}
            locale={locale}
            onGatewaySignal={runtime.onGatewaySignal}
            onAppPin={runtime.reportAppPin}
          />
        ) : (
          <RuntimeStatePanel kind="busy" title={t("resolvingTitle")} elapsedSeconds={elapsedSeconds} />
        );
        break;
      case "cold":
        content = (
          <RuntimeStatePanel
            kind="notice"
            title={t("coldTitle")}
            body={t(runtime.interrupted ? "coldInterruptedBody" : "coldBody")}
            action={{ label: t("coldAction"), onClick: runtime.continueSession, trackId: "runtime.continue" }}
          />
        );
        break;
      case "quota_exceeded":
        content = <QuotaCard quota={runtime.quota} interrupted={runtime.interrupted} onSelectSession={onSelectSession} onRetry={runtime.retry} />;
        break;
      case "billing_rejected":
        content = <BillingCard billing={runtime.billing} interrupted={runtime.interrupted} workspaceId={workspaceId} onRetry={runtime.continueSession} />;
        break;
      case "forbidden":
        content = (
          <RuntimeStatePanel
            kind="error"
            title={t("forbiddenTitle")}
            body={t("forbiddenBody")}
            detail={runtime.detail}
            action={retryAction()}
          />
        );
        break;
      case "unauthorized":
        content = <RuntimeStatePanel kind="busy" title={t("unauthorizedTitle")} />;
        break;
      case "unavailable":
        // The control plane answered 404: an older control plane without the runtime routes.
        content = (
          <RuntimeStatePanel
            kind="notice"
            title={t("unavailableTitle")}
            body={t("unavailableBody")}
            detail={runtime.detail}
            action={retryAction()}
          />
        );
        break;
      case "timeout":
        content = (
          <RuntimeStatePanel
            kind="error"
            title={t("timeoutTitle")}
            body={t("timeoutBody", { seconds: Math.round(AGENT_RUNTIME_TIMEOUT_MS / 1000) })}
            detail={runtime.detail}
            action={retryAction()}
          />
        );
        break;
      case "failed":
        content = (
          <RuntimeStatePanel
            kind="error"
            title={t(runtime.interrupted ? "failedInterruptedTitle" : "failedTitle")}
            body={runtime.interrupted ? t("failedInterruptedBody") : undefined}
            detail={runtime.detail}
            action={retryAction()}
          />
        );
        break;
      case "app_loading":
        content = <RuntimeStatePanel kind="busy" title={t("appLoadingTitle", { pin: runtimePin ?? "—" })} />;
        break;
      case "app_error":
        content = runtime.code === "not_found" ? (
          <RuntimeStatePanel
            kind="error"
            title={t("appMissingTitle")}
            body={t("appMissingBody", {
              pin: runtimePin ?? "—",
              url: appManifestUrl(config.opencodeAppBaseUrl, runtimePin ?? ""),
            })}
            detail={runtime.detail}
            action={retryAction()}
          />
        ) : runtime.code === "pin_mismatch" ? (
          // The loader, or the App page itself, verified the build against the runtime pin and they differ.
          <RuntimeStatePanel
            kind="error"
            title={t("pinMismatchTitle")}
            body={t("pinMismatchBody", { runtimePin: runtimePin ?? "—", appPin: appPin ?? "—" })}
            detail={runtime.detail}
            action={retryAction()}
          />
        ) : (
          <RuntimeStatePanel
            kind="error"
            title={t("appFailedTitle")}
            detail={runtime.detail}
            action={retryAction()}
          />
        );
        break;
    }
  }

  const banner = !runtime.online
    ? "offline"
    : runtime.mounted && runtime.unreachable >= UNREACHABLE_CHECK_THRESHOLD
      ? "control-plane"
      : null;

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden font-sans" data-testid="agent-runtime" data-agent-status={runtime.status}>
      {banner && <ConnectionBanner reason={banner} />}
      {content}
      {runtime.mounted && runtime.gatewayFailures >= GATEWAY_FAILURE_THRESHOLD && (
        <GatewayUnavailable
          onRetry={() => {
            // Hide the notice, let the App try again, and ask the control plane what it knows.
            runtime.resetGatewayFailures();
            void runtime.checkNow();
          }}
        />
      )}
      <RuntimeStatusBar
        mode="opencode"
        runtimePin={runtimePin}
        appPin={appPin}
        gatewayUrl={gatewayUrl}
        opencodeSessionId={runtime.info?.opencodeSessionId ?? null}
        liveState={runtime.info?.state ?? null}
        billing={runtime.billing}
        warning={config.warning}
      />
    </div>
  );
}

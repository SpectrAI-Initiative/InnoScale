import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { useTheme } from "next-themes";
import { AGENT_RUNTIME_TIMEOUT_MS } from "@/api/opencode-runtime";
import { useLocale, useTranslations } from "@/i18n";
import { beginReauthentication } from "@/lib/auth/reauth";
import { useAgentRuntimeContext } from "./agent-runtime-context";
import { BillingCard } from "./billing-card";
import { isSupportedLocale, type AppLocale, type AppTheme } from "./opencode/bridge";
import { ConnectionBanner } from "./connection-banner";
import { GatewayUnavailable } from "./gateway-unavailable";
import { OpenCodeSlot } from "./open-code-slot";
import { ColdHistoryView, OpencodeChat } from "./opencode-chat/opencode-chat";
import { appManifestUrl } from "./opencode/load-opencode-app";
import { GATEWAY_FAILURE_THRESHOLD, UNREACHABLE_CHECK_THRESHOLD } from "./runtime-reducer";
import { QuotaCard } from "./quota-card";
import { RuntimeStatePanel, type RuntimePanelAction } from "./runtime-state-panel";
import { RuntimeStatusBar } from "./runtime-status-bar";
import { useAgentRuntime } from "./use-agent-runtime";

/**
 * Render the conversation in the shell instead of the stand-in OpenCode iframe.
 * The runtime, Gateway, billing gates and the App loader all stay in place; this
 * only swaps the component mounted in the ready state. Set to false to go back
 * to the iframe App verbatim.
 */
const USE_NATIVE_CHAT = true;

interface OpenCodeRuntimeProps {
  workspaceId: string;
  sessionId: string;
  /** Switches the rail to another session; the quota card uses it to name the busy ones. */
  onSelectSession?: (sessionId: string) => void;
  /** First-question auto-title forwarded to the chat; parent renames default names. */
  onFirstPrompt?: (text: string) => void;
  /** Open an agent-produced artifact in the right-hand preview panel. */
  onOpenPreview?: (path: string) => void;
  /** Override native chat vs official #opencode-slot mount (defaults to USE_NATIVE_CHAT). */
  useNativeChat?: boolean;
  /**
   * The control plane refused this session (403). The usual cause is that it
   * was deleted in another tab or device, so the shell re-reads the session
   * list from COS and moves the rail off it (U38).
   */
  onSessionGone?: (sessionId: string) => void;
  onExecutingChange?: (executing: boolean) => void;
  onBindStop?: (stop: (() => Promise<void>) | null) => void;
  initialPrompt?: string;
  onInitialPromptConsumed?: () => void;
}

/**
 * Agent area when AGENT_RUNTIME=opencode: asks the control plane for the
 * session's runtime and mounts the official OpenCode App once it is ready.
 * While the App is mounted the shell keeps watching the runtime, so a sandbox
 * that is recycled, suspended or lost is shown here and not left to the App.
 */
export function OpenCodeRuntime({ workspaceId, sessionId, onSelectSession, onFirstPrompt, onOpenPreview, onSessionGone, useNativeChat = USE_NATIVE_CHAT, onExecutingChange, onBindStop, initialPrompt, onInitialPromptConsumed }: OpenCodeRuntimeProps) {
  const t = useTranslations("agentRuntime");
  const { config, runtimeApi, appLoader } = useAgentRuntimeContext();
  const runtime = useAgentRuntime({ workspaceId, sessionId, runtimeApi, appLoader, loadApp: !useNativeChat });
  const location = useLocation();
  const { resolvedTheme } = useTheme();
  const activeLocale = useLocale();
  const theme: AppTheme = resolvedTheme === "dark" ? "dark" : "light";
  const locale: AppLocale = isSupportedLocale(activeLocale) ? activeLocale : "en";
  const [dismissedDegradedKey, setDismissedDegradedKey] = useState<string | null>(null);
  const unauthorized = runtime.status === "unauthorized";

  useEffect(() => {
    if (!unauthorized) return;
    // The app session ended mid-use: go through the login entry and come back to this session.
    beginReauthentication(location.pathname + location.search);
  }, [unauthorized, location.pathname, location.search]);

  const forbidden = runtime.status === "forbidden";
  // Held in a ref: the parent passes a fresh closure each render, and the
  // refresh must fire once per refusal, not on every parent render.
  const onSessionGoneRef = useRef(onSessionGone);
  useEffect(() => {
    onSessionGoneRef.current = onSessionGone;
  });
  useEffect(() => {
    if (!forbidden) return;
    onSessionGoneRef.current?.(sessionId);
  }, [forbidden, sessionId]);

  if (!config) return null;

  const elapsedSeconds = Math.floor(runtime.elapsedMs / 1000);
  const retryAction = (): RuntimePanelAction => ({ label: t("retry"), onClick: runtime.retry });
  const runtimePin = runtime.info?.runtimePin ?? null;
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
        // 新建/冷启动通常只需 1-2 秒。用「启动主机」表述，不暴露沙箱实现细节，
        // 也不展示控制面进度与等待秒数，避免用户误以为卡住。
        content = (
          <RuntimeStatePanel
            kind="busy"
            scene="host"
            title={t("startingTitle")}
            body={runtime.interrupted ? t("resumingInterruptedBody") : undefined}
          />
        );
        break;
      case "restoring":
        content = (
          <RuntimeStatePanel
            kind="busy"
            scene="host"
            title={t("restoringTitle")}
            body={runtime.interrupted ? t("resumingInterruptedBody") : undefined}
            progress={runtime.progress}
            elapsedSeconds={elapsedSeconds}
          />
        );
        break;
      case "ready":
        // Chat surface: the shell renders the conversation itself against the
        // same Gateway the official App uses. runtime.app / pins / state machine
        // are untouched; flip USE_NATIVE_CHAT to restore the iframe mount.
        content = runtime.info?.opencodeSessionId && useNativeChat ? (
          <OpencodeChat
            // Remount on every product/OpenCode session pair so a rail switch
            // cannot reuse the previous transcript or a half-finished COS seed.
            key={`${sessionId}:${runtime.info.opencodeSessionId}`}
            serverUrl={gatewayUrl}
            sessionId={runtime.info.opencodeSessionId}
            // The route's session is the product session the Gateway knows the binding by.
            productSessionId={sessionId}
            workspaceId={workspaceId}
            locale={locale}
            onGatewaySignal={runtime.onGatewaySignal}
            onFirstPrompt={onFirstPrompt}
            onOpenPreview={onOpenPreview}
            onExecutingChange={onExecutingChange}
            onBindStop={onBindStop}
            initialPrompt={initialPrompt}
            onInitialPromptConsumed={onInitialPromptConsumed}
          />
        ) : runtime.app && runtime.info?.opencodeSessionId ? (
          <OpenCodeSlot
            app={runtime.app}
            serverUrl={gatewayUrl}
            sessionId={runtime.info.opencodeSessionId}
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
        content = useNativeChat ? (
          <ColdHistoryView
            workspaceId={workspaceId}
            sessionId={sessionId}
            locale={locale}
            title={t("coldTitle")}
            body={t(runtime.interrupted ? "coldInterruptedBody" : "coldBody")}
            actionLabel={t(runtime.interrupted ? "coldRestoreAction" : "coldAction")}
            onContinue={runtime.continueSession}
            onOpenPreview={onOpenPreview}
          />
        ) : (
          <RuntimeStatePanel
            kind="notice"
            title={t("coldTitle")}
            body={t(runtime.interrupted ? "coldInterruptedBody" : "coldBody")}
            action={{
              label: t(runtime.interrupted ? "coldRestoreAction" : "coldAction"),
              onClick: runtime.continueSession,
            }}
          />
        );
        break;
      case "quota_exceeded":
        content = <QuotaCard quota={runtime.quota} interrupted={runtime.interrupted} onSelectSession={onSelectSession} onRetry={runtime.continueSession} />;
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
      case "failed": {
        const failedTitle =
          runtime.code === "sandbox_capacity"
            ? t("platformCapacityTitle")
            : runtime.code === "sandbox_circuit_open"
              ? t("platformCircuitOpenTitle")
              : runtime.code === "sandbox_disabled"
                ? t("platformDisabledTitle")
                : t(runtime.interrupted ? "failedInterruptedTitle" : "failedTitle");
        const failedBody =
          runtime.code === "sandbox_capacity"
            ? t("platformCapacityBody")
            : runtime.code === "sandbox_circuit_open"
              ? t("platformCircuitOpenBody")
              : runtime.code === "sandbox_disabled"
                ? t("platformDisabledBody")
                : runtime.interrupted
                  ? t("failedInterruptedBody")
                  : undefined;
        content = (
          <RuntimeStatePanel
            kind="error"
            title={failedTitle}
            body={failedBody}
            detail={runtime.detail}
            action={retryAction()}
          />
        );
        break;
      }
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
  const degradedKey =
    runtime.status === "ready" && runtime.info?.degraded === true
      ? `${sessionId}:${runtime.info.opencodeSessionId ?? ""}`
      : null;
  const showDegradedBanner = degradedKey !== null && dismissedDegradedKey !== degradedKey;

  return (
    <div
      className="flex h-full min-w-0 flex-col overflow-hidden font-sans"
      data-testid="agent-runtime"
      data-agent-status={runtime.status}
      data-runtime-code={runtime.code ?? ""}
      data-session-id={sessionId}
    >
      {banner && <ConnectionBanner reason={banner} />}
      {showDegradedBanner && (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200"
          role="status"
          data-testid="agent-degraded-banner"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
            <span className="truncate">{t("degradedBanner")}</span>
          </div>
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-amber-500/20"
            data-testid="agent-degraded-dismiss"
            aria-label={t("dismissBanner")}
            onClick={() => setDismissedDegradedKey(degradedKey)}
          >
            {t("dismissBanner")}
          </button>
        </div>
      )}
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
      {/* Runtime status is kept mounted for pin verification (Gate I3) but hidden
          from the chat surface to match the online workspace layout. */}
      <div className="oc-runtime-status-hidden">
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
    </div>
  );
}

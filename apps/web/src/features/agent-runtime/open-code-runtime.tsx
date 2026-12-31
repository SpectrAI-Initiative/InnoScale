import { useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "react-router";
import { useTheme } from "next-themes";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { AGENT_RUNTIME_TIMEOUT_MS } from "@/api/opencode-runtime";
import { useLocale, useTranslations } from "@/i18n";
import { beginReauthentication } from "@/lib/auth/reauth";
import { useAgentRuntimeContext } from "./agent-runtime-context";
import { QUEUE_CANCELLED, QUEUE_UPDATE_UNCONFIRMED } from "./background-launches";
import { BillingCard } from "./billing-card";
import { isSupportedLocale, type AppLocale, type AppTheme } from "./opencode/bridge";
import { ConnectionBanner } from "./connection-banner";
import { GatewayUnavailable } from "./gateway-unavailable";
import { OpenCodeSlot } from "./open-code-slot";
import { ColdHistoryView, OpencodeChat } from "./opencode-chat/opencode-chat";
import { useHostOverview } from "./host-overview-context";
import { appManifestUrl } from "./opencode/load-opencode-app";
import { GATEWAY_FAILURE_THRESHOLD, UNREACHABLE_CHECK_THRESHOLD } from "./runtime-reducer";
import { QuotaCard } from "./quota-card";
import { RuntimeStatePanel, type RuntimePanelAction } from "./runtime-state-panel";
import { RuntimeStatusBar } from "./runtime-status-bar";
import { RestoreNoticeBanner } from "./restore-notice-banner";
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
  /** Product conversation title, used to distinguish first-time welcome from titled empty sessions. */
  sessionName?: string;
  /** Per-user storage scope for persisting unsent composer drafts. */
  storageScope?: string | null;
  /** Switches the rail to another session; the quota card uses it to name the busy ones. */
  onSelectSession?: (sessionId: string) => void;
  /** Opens a session that lives in another workspace. */
  onOpenElsewhere?: (workspaceId: string, productSessionId: string) => void;
  /** First-question auto-title forwarded to the chat; parent renames default names. */
  onFirstPrompt?: (text: string, productSessionId?: string) => void;
  /** Open an agent-produced artifact in the right-hand preview panel. */
  onOpenPreview?: (path: string) => void;
  onExecutingChange?: (executing: boolean) => void;
  onBindStop?: (stop: (() => Promise<void>) | null) => void;
  /** Override native chat vs official #opencode-slot mount (defaults to USE_NATIVE_CHAT). */
  useNativeChat?: boolean;
}

/**
 * Agent area when AGENT_RUNTIME=opencode: asks the control plane for the
 * session's runtime and mounts the official OpenCode App once it is ready.
 * While the App is mounted the shell keeps watching the runtime, so a sandbox
 * that is recycled, suspended or lost is shown here and not left to the App.
 */
export function OpenCodeRuntime({ workspaceId, sessionId, sessionName, storageScope, onSelectSession, onOpenElsewhere, onFirstPrompt, onOpenPreview, onExecutingChange, onBindStop, useNativeChat = USE_NATIVE_CHAT }: OpenCodeRuntimeProps) {
  const t = useTranslations("agentRuntime");
  const { config, runtimeApi, appLoader } = useAgentRuntimeContext();
  const runtime = useAgentRuntime({ workspaceId, sessionId, runtimeApi, appLoader, loadApp: !useNativeChat, onFirstPrompt });
  const hosts = useHostOverview();
  const location = useLocation();
  const { resolvedTheme } = useTheme();
  const activeLocale = useLocale();
  const theme: AppTheme = resolvedTheme === "dark" ? "dark" : "light";
  const locale: AppLocale = isSupportedLocale(activeLocale) ? activeLocale : "en";
  const unauthorized = runtime.status === "unauthorized";
  const lastToastedDraftId = useRef<number | null>(null);

  useEffect(() => {
    const draft = runtime.restoredDraft;
    if (!draft || draft.id === lastToastedDraftId.current) return;
    lastToastedDraftId.current = draft.id;
    if (draft.message === QUEUE_CANCELLED) return;
    if (draft.message === QUEUE_UPDATE_UNCONFIRMED) {
      toast.error(locale === "zh"
        ? "未能确认追加消息已排队，已退回输入框。请核对队列后再发送。"
        : "Queue update unconfirmed. Check the queue before resending the restored text.");
      return;
    }
    toast.error(
      locale === "zh"
        ? "消息发送失败，已退回输入框，请重试"
        : "Failed to send message; restored to the input box.",
    );
  }, [runtime.restoredDraft, locale]);

  useEffect(() => {
    if (!unauthorized) return;
    // The app session ended mid-use: go through the login entry and come back to this session.
    beginReauthentication(location.pathname + location.search);
  }, [unauthorized, location.pathname, location.search]);

  if (!config) return null;

  const elapsedSeconds = Math.floor(runtime.elapsedMs / 1000);
  const retryAction = (): RuntimePanelAction => ({ label: t("retry"), onClick: runtime.retry });
  const runtimePin = runtime.info?.runtimePin ?? null;
  const appPin = runtime.appPin;
  const gatewayUrl = runtime.info?.gatewayBaseUrl ?? config.opencodeGatewayBaseUrl;
  const zh = locale === "zh";
  const cancelWait = () => {
    void runtime.cancelWaitForSlot().then((confirmed) => {
      if (confirmed) toast.success(zh ? "已取消排队，消息未发送。" : "Queue cancelled. No message sent.");
    }, (error: { status?: number }) => {
      toast.error(error?.status === 409
        ? (zh ? "消息已开始提交，无法取消排队。运行中可点击终止。" : "Submission started. Use Stop once running.")
        : (zh ? "未确认取消，请核对对话状态，避免重复发送。" : "Cancellation unconfirmed. Check the conversation before resending."));
    });
  };
  const isStopping = Boolean(hosts.stoppingSessionIds?.has(sessionId));
  // Host state as the control plane last said for this conversation; the shared overview refines it.
  const answeredHost = runtime.info?.host?.state ?? null;
  const coldHost = hosts.hostOf(sessionId)?.state ??
    (hosts.overview && (answeredHost === "releasing" || answeredHost === "pausing") ? "none" : answeredHost ?? "none");
  const serverQueued = runtime.serverQueueItem;
  const attachingPrompt = useNativeChat && !runtime.mounted &&
    (runtime.status === "cold" || runtime.status === "resolving" || runtime.status === "quota_exceeded")
    ? runtime.attachingPrompt : null;
  const activeQueuedPrompt = serverQueued?.prompt ?? attachingPrompt ?? runtime.pendingPrompt;
  const pendingNote = activeQueuedPrompt
    ? (zh ? "你的消息会在主机就绪后自动发送。" : "Your message is sent as soon as the host is ready.")
    : undefined;
  const startingFooterText = runtime.status === "restoring"
    ? (zh
        ? `正在恢复对话现场${runtime.progress ? ` · ${runtime.progress}` : activeQueuedPrompt ? "，就绪后将自动发送消息" : "…"}`
        : `Restoring conversation${runtime.progress ? ` · ${runtime.progress}` : activeQueuedPrompt ? " — your message will send once ready" : "…"}`)
    : runtime.interrupted
      ? (zh ? "连接已中断，正在重新启动主机…" : "Connection interrupted; restarting the host…")
      : (zh
          ? (activeQueuedPrompt ? "正在启动主机，就绪后将自动发送消息" : "正在启动主机…")
          : (activeQueuedPrompt ? "Starting host — your message will send once ready" : "Starting host…"));
  const inlineStartingFooter = (
    <div className="quota-footer starting-footer" data-testid="starting-footer">
      <div className="quota-footer-bar">
        <span className="quota-footer-main" role="status" aria-live="polite">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <span>{startingFooterText}</span>
        </span>
      </div>
    </div>
  );
  const blankWait = (
    <div className="oc-chat oc-chat-blank-wait" role="status" aria-live="polite" data-testid="chat-loading-ellipsis">
      <span className="oc-chat-typing" aria-label="…"><span /><span /><span /></span>
    </div>
  );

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
  } else if (attachingPrompt) {
    content = (
      <ColdHistoryView
        key={`${workspaceId}:${sessionId}`}
        workspaceId={workspaceId}
        sessionId={sessionId}
        sessionName={sessionName}
        storageScope={storageScope}
        locale={locale}
        hostState="starting"
        queuedPrompt={attachingPrompt}
        attaching
        onSend={runtime.sendFromCold}
        onWake={runtime.continueSession}
        onOpenPreview={onOpenPreview}
      />
    );
  } else if (
    serverQueued &&
    !runtime.mounted &&
    runtime.status !== "forbidden" &&
    runtime.status !== "unauthorized" &&
    runtime.status !== "billing_rejected"
  ) {
    content = (
      <ColdHistoryView
        key={`${workspaceId}:${sessionId}`}
        workspaceId={workspaceId}
        sessionId={sessionId}
        sessionName={sessionName}
        storageScope={storageScope}
        locale={locale}
        hostState={serverQueued.status === "dispatching" ? "starting" : "queued"}
        queuedPrompt={serverQueued.prompt}
        queuedWaiting={true}
        draft={runtime.coldDraft}
        onSend={runtime.sendFromCold}
        onWake={runtime.continueSession}
        onOpenPreview={onOpenPreview}
        footer={
          serverQueued.status === "dispatching" ? (
            <>
              {inlineStartingFooter}
              {serverQueued.cancellable && (
                <button type="button" className="quota-footer-btn" onClick={cancelWait}>
                  {zh ? "取消排队" : "Cancel queue"}
                </button>
              )}
            </>
          ) : (
            <QuotaCard
              quota={runtime.serverQuota}
              interrupted={runtime.interrupted}
              workspaceId={workspaceId}
              onSelectSession={onSelectSession}
              onOpenElsewhere={onOpenElsewhere}
              onRetry={runtime.continueSession}
              onCancelWait={cancelWait}
              waiting={true}
              pendingPrompt={serverQueued.prompt}
              queuePosition={runtime.queuePosition}
            />
          )
        }
      />
    );
  } else {
    switch (runtime.status) {
      case "resolving":
        content = useNativeChat
          ? blankWait
          : <RuntimeStatePanel kind="busy" title={t("resolvingTitle")} elapsedSeconds={elapsedSeconds} />;
        break;
      case "starting":
        content = useNativeChat ? (
          <ColdHistoryView
            key={`${workspaceId}:${sessionId}`}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionName={sessionName}
            storageScope={storageScope}
            locale={locale}
            hostState="starting"
            queuedPrompt={runtime.pendingPrompt}
            queuedWaiting={true}
            draft={runtime.coldDraft}
            onSend={runtime.sendFromCold}
            onWake={runtime.continueSession}
            onOpenPreview={onOpenPreview}
            footer={inlineStartingFooter}
          />
        ) : (
          <RuntimeStatePanel
            kind="busy"
            scene="host"
            title={t("startingTitle")}
            body={runtime.interrupted ? t("resumingInterruptedBody") : pendingNote}
          />
        );
        break;
      case "restoring":
        content = useNativeChat ? (
          <ColdHistoryView
            key={`${workspaceId}:${sessionId}`}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionName={sessionName}
            storageScope={storageScope}
            locale={locale}
            hostState="starting"
            queuedPrompt={runtime.pendingPrompt}
            queuedWaiting={true}
            draft={runtime.coldDraft}
            onSend={runtime.sendFromCold}
            onWake={runtime.continueSession}
            onOpenPreview={onOpenPreview}
            footer={inlineStartingFooter}
          />
        ) : (
          <RuntimeStatePanel
            kind="busy"
            scene="host"
            title={t("restoringTitle")}
            body={runtime.interrupted ? t("resumingInterruptedBody") : pendingNote}
            progress={runtime.progress}
            elapsedSeconds={elapsedSeconds}
          />
        );
        break;
      case "ready":
        // Chat surface: the shell renders the conversation itself against the
        // same Gateway the official App uses. runtime.app / pins / state machine
        // are untouched; flip USE_NATIVE_CHAT to restore the iframe mount.
        content = isStopping ? (
          useNativeChat ? blankWait : <RuntimeStatePanel kind="busy" title={t("resolvingTitle")} elapsedSeconds={elapsedSeconds} />
        ) : runtime.info?.opencodeSessionId && useNativeChat ? (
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
            onHistoryFallback={runtime.checkNow}
            onFirstPrompt={onFirstPrompt}
            onOpenPreview={onOpenPreview}
            onExecutingChange={onExecutingChange}
            onBindStop={onBindStop}
            historyPreview={runtime.attachingPrompt}
            initialPrompt={runtime.pendingPrompt}
            onInitialPromptConsumed={runtime.consumePendingPrompt}
            restoredDraft={runtime.restoredDraft}
            contextBridged={runtime.info?.contextBridged === true}
            sessionName={sessionName}
            storageScope={storageScope}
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
        ) : useNativeChat ? blankWait : (
          <RuntimeStatePanel kind="busy" title={t("resolvingTitle")} elapsedSeconds={elapsedSeconds} />
        );
        break;
      case "cold":
        // History first, composer always usable: sending is what wakes or
        // starts the host. Opening never touches a host.
        content = (
          <ColdHistoryView
            key={`${workspaceId}:${sessionId}`}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionName={sessionName}
            storageScope={storageScope}
            locale={locale}
            hostState={coldHost}
            draft={runtime.coldDraft}
            onSend={runtime.sendFromCold}
            onWake={runtime.continueSession}
            onOpenPreview={onOpenPreview}
          />
        );
        break;
      case "quota_exceeded":
        content = (
          <ColdHistoryView
            key={`${workspaceId}:${sessionId}`}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionName={sessionName}
            storageScope={storageScope}
            locale={locale}
            hostState={runtime.waitingForSlot ? "queued" : coldHost}
            queuedPrompt={runtime.pendingPrompt}
            queuedWaiting={runtime.waitingForSlot}
            draft={runtime.coldDraft}
            onSend={runtime.sendFromCold}
            onWake={runtime.continueSession}
            onOpenPreview={onOpenPreview}
            footer={(
              <QuotaCard
                quota={runtime.quota}
                interrupted={runtime.interrupted}
                workspaceId={workspaceId}
                onSelectSession={onSelectSession}
                onOpenElsewhere={onOpenElsewhere}
                onRetry={runtime.continueSession}
                onWait={runtime.waitForSlot}
                onCancelWait={cancelWait}
                waiting={runtime.waitingForSlot}
                pendingPrompt={runtime.pendingPrompt}
                queuePosition={runtime.queuePosition}
              />
            )}
          />
        );
        break;
      case "billing_rejected":
        content = useNativeChat ? (
          <ColdHistoryView
            key={`${workspaceId}:${sessionId}`}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionName={sessionName}
            storageScope={storageScope}
            locale={locale}
            hostState={coldHost}
            readOnly
            draft={runtime.coldDraft}
            onSend={runtime.sendFromCold}
            onWake={runtime.continueSession}
            onOpenPreview={onOpenPreview}
            footer={(
              <BillingCard
                variant="inline"
                billing={runtime.billing}
                interrupted={runtime.interrupted}
                workspaceId={workspaceId}
                onRetry={runtime.continueSession}
                onDismiss={runtime.dismissRejection}
              />
            )}
          />
        ) : (
          <BillingCard billing={runtime.billing} interrupted={runtime.interrupted} workspaceId={workspaceId} onRetry={runtime.continueSession} />
        );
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
        content = useNativeChat ? (
          <ColdHistoryView
            key={`${workspaceId}:${sessionId}`}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionName={sessionName}
            storageScope={storageScope}
            locale={locale}
            hostState={coldHost}
            readOnly
            draft={runtime.coldDraft}
            onSend={runtime.sendFromCold}
            onWake={runtime.continueSession}
            onOpenPreview={onOpenPreview}
            footer={(
              <RuntimeStatePanel
                kind="error"
                variant="inline"
                title={t("timeoutTitle")}
                body={t("timeoutBody", { seconds: Math.round(AGENT_RUNTIME_TIMEOUT_MS / 1000) })}
                detail={runtime.detail}
                action={retryAction()}
                secondaryAction={{ label: zh ? "查看历史" : "View history", onClick: runtime.dismissRejection }}
              />
            )}
          />
        ) : (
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
        content = useNativeChat ? (
          <ColdHistoryView
            key={`${workspaceId}:${sessionId}`}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionName={sessionName}
            storageScope={storageScope}
            locale={locale}
            hostState={coldHost}
            readOnly
            draft={runtime.coldDraft}
            onSend={runtime.sendFromCold}
            onWake={runtime.continueSession}
            onOpenPreview={onOpenPreview}
            footer={(
              <RuntimeStatePanel
                kind="error"
                variant="inline"
                title={t(runtime.interrupted ? "failedInterruptedTitle" : "failedTitle")}
                body={runtime.interrupted ? t("failedInterruptedBody") : undefined}
                detail={runtime.detail}
                action={retryAction()}
                secondaryAction={{ label: zh ? "查看历史" : "View history", onClick: runtime.dismissRejection }}
              />
            )}
          />
        ) : (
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
        content = isStopping && useNativeChat
          ? blankWait
          : <RuntimeStatePanel kind="busy" title={t("appLoadingTitle", { pin: runtimePin ?? "—" })} />;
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
    <div
      className="flex h-full min-w-0 flex-col overflow-hidden font-sans"
      data-testid="agent-runtime"
      data-session-id={sessionId}
      data-agent-status={runtime.status}
    >
      {banner && <ConnectionBanner reason={banner} />}
      {runtime.status === "ready" && (runtime.info?.restoreNotice || runtime.info?.degraded) && (
        <RestoreNoticeBanner notice={runtime.info?.restoreNotice ?? null} />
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

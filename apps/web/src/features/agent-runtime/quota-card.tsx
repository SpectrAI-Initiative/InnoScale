import { useState } from "react";
import { Clock, Power } from "lucide-react";
import type { AgentQuotaHolder, AgentQuotaInfo } from "@/api/opencode-runtime";
import { useLocale, useTranslations } from "@/i18n";
import { HostDot } from "./host-capsule";
import { durationLabel, hostCopy, sinceLabel } from "./host-copy";
import { useHostOverview } from "./host-overview-context";
import { NoticeRow, RuntimeNoticeCard } from "./runtime-notice-card";
import type { RuntimePanelAction } from "./runtime-state-panel";
import "./host-overview.css";

interface QuotaCardProps {
  /** Who holds the sandboxes, when the Broker said. */
  quota: AgentQuotaInfo | null;
  /** The App was mounted when the refusal arrived. */
  interrupted: boolean;
  /** Switches the rail to a session, for the user to finish it there. */
  onSelectSession?: (sessionId: string) => void;
  onRetry: () => void;
  /** Queue this conversation: it starts by itself as soon as a slot frees up. */
  onWait?: () => void;
  onCancelWait?: () => void;
  waiting?: boolean;
  /** A message is waiting to be sent once the host is up. */
  pendingPrompt?: string | null;
}

/**
 * Every slot is held by a host that is running or starting (an idle one
 * would have been put to sleep automatically). The card says who holds them,
 * what each is doing and for how long, and offers the three ways out:
 * wait in line, release one now, or switch to it.
 */
export function QuotaCard({ quota, interrupted, onSelectSession, onRetry, onWait, onCancelWait, waiting = false, pendingPrompt }: QuotaCardProps) {
  const t = useTranslations("agentRuntime");
  const zh = useLocale() === "zh";
  const hosts = useHostOverview();
  const [releasing, setReleasing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Prefer the live overview for each holder's state; fall back to the refusal's snapshot.
  const holders: AgentQuotaHolder[] = (quota?.active ?? []).map((holder) => {
    const live = hosts.hostOf(holder.productSessionId);
    return live ? { ...holder, state: live.state, lastActiveAt: live.lastActiveAt, readyAt: live.readyAt } : holder;
  });

  const releaseAndContinue = async (holder: AgentQuotaHolder) => {
    setReleasing(holder.productSessionId);
    setError(null);
    try {
      await hosts.release(holder.productSessionId);
      onRetry();
    } catch {
      setError(zh ? "释放失败，请稍后重试" : "Could not release the host; try again");
    } finally {
      setReleasing(null);
    }
  };

  const actions: RuntimePanelAction[] = waiting
    ? [
        ...(onCancelWait ? [{ label: zh ? "取消自动排队" : "Pause auto-wait", onClick: onCancelWait }] : []),
        { label: zh ? "立即重试" : "Retry now", onClick: onRetry },
      ]
    : [
        ...(onWait ? [{ label: zh ? "排队等待空位" : "Wait for a slot", onClick: onWait }] : []),
        { label: t("retry"), onClick: onRetry },
      ];

  return (
    <RuntimeNoticeCard
      kind="error"
      title={zh ? `${quota?.limit ?? 2} 台主机都在忙` : `All ${quota?.limit ?? 2} hosts are busy`}
      body={
        interrupted
          ? t("quotaInterruptedBody")
          : zh
            ? "运行中、启动中的主机不会被自动挤掉。任一任务结束后会自动启动本对话，你也可以立即释放其中一台。"
            : "Running and starting hosts are never preempted. This conversation will start automatically once any task finishes, or you can release one now."
      }
      actions={actions}
    >
      {waiting && (
        <NoticeRow label={zh ? "排队状态" : "Auto-wait"}>
          <span
            className="inline-flex items-center gap-1.5 rounded-md bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-300"
            role="status"
            aria-live="polite"
            data-testid="quota-auto-waiting"
          >
            <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {zh
                ? `正在自动等待空位：任一主机转为待命中或释放后，将自动启动${pendingPrompt ? "并发送你的消息" : ""}`
                : `Watching for a free slot: starts automatically as soon as any host becomes idle or is released${pendingPrompt ? ", then sends your message" : ""}`}
            </span>
          </span>
        </NoticeRow>
      )}
      {holders.length > 0 && (
        <NoticeRow label={t("quotaActive", { limit: quota?.limit ?? 2 })}>
          <ul className="flex flex-col gap-2 sm:items-end">
            {holders.map((holder) => {
              const state = holder.state ?? "running";
              const copy = hostCopy(state, zh);
              const since = state === "running" ? durationLabel(holder.lastActiveAt, zh) : sinceLabel(holder.lastActiveAt, zh);
              return (
                <li key={holder.productSessionId} className="flex flex-wrap items-center justify-end gap-2" data-testid={`quota-holder-${holder.productSessionId}`}>
                  <HostDot state={state} />
                  {onSelectSession ? (
                    <button
                      type="button"
                      className="rounded px-1 text-primary underline-offset-2 hover:underline"
                      onClick={() => onSelectSession(holder.productSessionId)}
                    >
                      {t("quotaOpenSession", { name: holder.name })}
                    </button>
                  ) : (
                    <span>{holder.name}</span>
                  )}
                  <span className={`host-chip host-chip--${copy.tone}`}>{copy.label}{since ? ` · ${since}` : ""}</span>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                    disabled={releasing !== null}
                    data-testid={`quota-release-${holder.productSessionId}`}
                    onClick={() => void releaseAndContinue(holder)}
                  >
                    <Power className="h-3 w-3" aria-hidden="true" />
                    {releasing === holder.productSessionId ? (zh ? "释放中…" : "Releasing…") : (zh ? "释放并开始" : "Release & start")}
                  </button>
                </li>
              );
            })}
          </ul>
          {error && <p className="mt-1.5 text-xs text-destructive" role="alert">{error}</p>}
        </NoticeRow>
      )}
    </RuntimeNoticeCard>
  );
}

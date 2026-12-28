import { useState } from "react";
import { Clock, Power } from "lucide-react";
import type { AgentQuotaHolder, AgentQuotaInfo } from "@/api/opencode-runtime";
import { useLocale, useTranslations } from "@/i18n";
import { HostDot } from "./host-capsule";
import { durationLabel, hostCopy, sinceLabel } from "./host-copy";
import { useHostOverview } from "./host-overview-context";
import "./host-overview.css";

interface QuotaCardProps {
  /** Who holds the sandboxes, when the Broker said. */
  quota: AgentQuotaInfo | null;
  /** The App was mounted when the refusal arrived. */
  interrupted: boolean;
  /** Current workspace, used to keep cross-workspace holders from selecting in the wrong rail. */
  workspaceId?: string;
  /** Switches the rail to another session, for the user to finish it there. */
  onSelectSession?: (sessionId: string) => void;
  /** Opens a holder session that belongs to a different workspace. */
  onOpenElsewhere?: (workspaceId: string, productSessionId: string) => void;
  onRetry: () => void;
  /** Queue this conversation: it starts by itself as soon as a slot frees up. */
  onWait?: () => void;
  onCancelWait?: () => void;
  waiting?: boolean;
  /** A message is waiting to be sent once the host is up. */
  pendingPrompt?: string | null;
  /** 1-based FIFO position when multiple conversations are queued. */
  queuePosition?: { position: number; total: number; aheadCount?: number } | null;
}

/**
 * Low-profile bottom quota note: keeps the customer inside their conversation
 * while explaining in small text why the task is queued and letting them
 * inspect, switch to, or release busy hosts on demand.
 */
export function QuotaCard({ quota, interrupted, workspaceId, onSelectSession, onOpenElsewhere, onRetry, onWait, onCancelWait, waiting = false, pendingPrompt, queuePosition }: QuotaCardProps) {
  const t = useTranslations("agentRuntime");
  const zh = useLocale() === "zh";
  const hosts = useHostOverview();
  const [expanded, setExpanded] = useState(false);
  const [releasing, setReleasing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isPlatform = quota?.scope === "platform";

  // In platform capacity mode, never show other users' sessions; surface only the current
  // account's own slot-holding hosts so the user can release one if desired.
  const holders: AgentQuotaHolder[] = isPlatform
    ? (hosts.overview?.hosts ?? [])
        .filter((host) => host.holdsSlot)
        .map((host) => ({
          productSessionId: host.productSessionId,
          name: host.name ?? host.productSessionId,
          workspaceId: host.workspaceId,
          state: host.state,
          lastActiveAt: host.lastActiveAt,
          readyAt: host.readyAt,
        }))
    : (quota?.active ?? []).map((holder) => {
        const live = hosts.hostOf(holder.productSessionId);
        return live
          ? {
              ...holder,
              workspaceId: live.workspaceId ?? holder.workspaceId,
              state: live.state,
              lastActiveAt: live.lastActiveAt,
              readyAt: live.readyAt,
            }
          : holder;
      });

  const limit = quota?.limit ?? hosts.overview?.limit ?? 2;
  const platformLimit = (quota?.limit && quota.limit > 0 ? quota.limit : hosts.overview?.platform?.limit) ?? null;
  const platformActive = hosts.overview?.platform?.activeCount ?? quota?.activeCount ?? platformLimit;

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

  const aheadCount = queuePosition?.aheadCount ?? 0;
  const queueBadge = isPlatform
    ? (aheadCount > 0
        ? (zh ? `（前方还有 ${aheadCount} 个任务）` : ` (${aheadCount} task${aheadCount === 1 ? "" : "s"} ahead)`)
        : queuePosition && queuePosition.total > 1
          ? (zh ? `（第 ${queuePosition.position}/${queuePosition.total} 位）` : ` (#${queuePosition.position} of ${queuePosition.total})`)
          : "")
    : (queuePosition && queuePosition.total > 1
        ? (zh ? `（第 ${queuePosition.position}/${queuePosition.total} 位）` : ` (#${queuePosition.position} of ${queuePosition.total})`)
        : "");
  const summary = isPlatform
    ? (waiting
        ? (zh
            ? `${platformLimit ? `当前平台并发主机已达上限（${platformActive ?? platformLimit}/${platformLimit}）` : "当前平台并发主机已达上限"}，已自动排队${queueBadge}，有空闲名额后将${queueBadge ? "按顺序" : "自动"}开始${pendingPrompt ? "并发送消息" : ""}`
            : `Platform capacity reached${platformLimit ? ` (${platformActive ?? platformLimit}/${platformLimit} active hosts)` : ""} — queued${queueBadge}, will start ${queueBadge ? "in order " : ""}when a slot opens${pendingPrompt ? " and send your message" : ""}`)
        : (zh
            ? `${interrupted ? "当前对话已暂停，" : ""}当前平台并发主机已达上限${platformLimit ? `（${platformActive ?? platformLimit}/${platformLimit}）` : ""}`
            : `${interrupted ? "Conversation paused — " : ""}Platform capacity reached${platformLimit ? ` (${platformActive ?? platformLimit}/${platformLimit} active hosts)` : ""}`))
    : (waiting
        ? (zh
            ? `当前 ${limit} 台主机都在忙，已自动排队${queueBadge}，空闲后将${queueBadge ? "按顺序" : "自动"}开始${pendingPrompt ? "并发送消息" : ""}`
            : `All ${limit} hosts are busy — queued${queueBadge}, will start ${queueBadge ? "in order " : ""}when one frees up${pendingPrompt ? " and send your message" : ""}`)
        : (zh
            ? `${interrupted ? "当前对话已暂停，" : ""}当前 ${limit} 台主机都在忙`
            : `${interrupted ? "Conversation paused — " : ""}All ${limit} hosts are busy`));

  return (
    <div className="quota-footer" data-testid="quota-footer">
      <div className="quota-footer-bar">
        <span
          className="quota-footer-main"
          role="status"
          aria-live="polite"
          data-testid={waiting ? "quota-auto-waiting" : undefined}
        >
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{summary}</span>
        </span>
        <div className="quota-footer-acts">
          {holders.length > 0 && (
            <button
              type="button"
              className="quota-footer-btn"
              data-testid="quota-toggle-holders"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? (zh ? "收起" : "Hide") : (zh ? "查看占用" : "View busy")}
            </button>
          )}
          {waiting && onCancelWait && (
            <button type="button" className="quota-footer-btn" onClick={onCancelWait}>
              {zh ? "取消排队" : "Pause queue"}
            </button>
          )}
          {!waiting && onWait && (
            <button type="button" className="quota-footer-btn" onClick={onWait}>
              {zh ? "排队等待空位" : "Wait for a slot"}
            </button>
          )}
          <button type="button" className="quota-footer-btn" data-track-id="runtime.retry" data-track-zone="runtime" onClick={onRetry}>
            {t("retry")}
          </button>
        </div>
      </div>
      {expanded && holders.length > 0 && (
        <div className="quota-footer-panel" data-testid="quota-holders-panel">
          <div className="quota-footer-panel-hd">
            {isPlatform
              ? (zh ? "当前账号占用的主机（释放可腾出平台名额）" : "Your active hosts (release one to free a platform slot)")
              : t("quotaActive", { limit })}
          </div>
          <ul className="quota-footer-list">
            {holders.map((holder) => {
              const state = holder.state ?? "running";
              const copy = hostCopy(state, zh);
              const since = state === "running" ? durationLabel(holder.lastActiveAt, zh) : sinceLabel(holder.lastActiveAt, zh);
              const isForeign = Boolean(workspaceId && holder.workspaceId && holder.workspaceId !== workspaceId);
              const openHolder = isForeign
                ? (onOpenElsewhere ? () => onOpenElsewhere(holder.workspaceId!, holder.productSessionId) : null)
                : (onSelectSession ? () => onSelectSession(holder.productSessionId) : null);
              return (
                <li key={holder.productSessionId} className="quota-footer-row" data-testid={`quota-holder-${holder.productSessionId}`}>
                  <HostDot state={state} />
                  {openHolder ? (
                    <button
                      type="button"
                      className="quota-footer-name"
                      data-track-id="runtime.quota.switch_session"
                      data-track-zone="runtime"
                      data-track-target-id={holder.productSessionId}
                      onClick={openHolder}
                    >
                      {t("quotaOpenSession", { name: holder.name })}
                    </button>
                  ) : (
                    <span>{holder.name}</span>
                  )}
                  <span className={`host-chip host-chip--${copy.tone}`}>{copy.label}{since ? ` · ${since}` : ""}</span>
                  <button
                    type="button"
                    className="quota-footer-row-release"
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
          {error && <p className="quota-footer-error" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { Clock, Moon, Power, Server, X } from "lucide-react";
import { toast } from "sonner";
import type { HostView } from "@/api/sandbox-hosts";
import { useLocale } from "@/i18n";
import { hostCopy, sinceLabel, type DisplayHostState } from "./host-copy";
import { useHostOverview } from "./host-overview-context";
import "./host-overview.css";

/** Small status dot used in the rail and the drawer. `none` renders nothing. */
export function HostDot({ state, className = "" }: { state: DisplayHostState; className?: string }) {
  const zh = useLocale() === "zh";
  if (state === "none") return null;
  const copy = hostCopy(state, zh);
  return (
    <span
      className={`host-dot host-dot--${copy.tone} ${className}`}
      data-testid="host-dot"
      data-host-state={state}
      title={`${copy.label} · ${copy.hint}`}
      aria-label={copy.label}
      role="img"
    >
      {state === "sleeping" ? <Moon aria-hidden="true" /> : state === "queued" ? <Clock aria-hidden="true" /> : null}
    </span>
  );
}

interface HostCapsuleProps {
  /** Names of this workspace's conversations, for hosts the overview cannot name. */
  sessionNames: Map<string, string>;
  currentSessionId: string | null;
  /** Open a conversation of this workspace. */
  onOpenSession: (productSessionId: string) => void;
  /** Open a conversation that lives in another workspace. */
  onOpenElsewhere?: (host: HostView) => void;
  /** Ask before releasing a running host; resolves true to go ahead. */
  confirmRelease?: (host: HostView, name: string) => Promise<boolean>;
}

/**
 * "主机 1/2": always tells the user how many active slots they hold, and opens
 * a drawer where every host is listed with what it is doing and the actions
 * that make sense for it (打开 / 休眠 / 释放). This is what lets a user
 * understand — and act on — the 2-host limit before running into it.
 */
export function HostCapsule({ sessionNames, currentSessionId, onOpenSession, onOpenElsewhere, confirmRelease }: HostCapsuleProps) {
  const zh = useLocale() === "zh";
  const { supported, overview, sleep, release, refresh } = useHostOverview();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [, setNow] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const tick = window.setInterval(() => setNow(Date.now()), 15_000);
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      window.clearInterval(tick);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, refresh]);

  if (!supported || !overview) return null;
  const full = overview.activeCount >= overview.limit;
  const running = overview.hosts.filter((host) => host.state === "running").length;
  const nameOf = (host: HostView) =>
    host.name ?? sessionNames.get(host.productSessionId) ?? (zh ? "其他项目中的对话" : "Conversation in another project");

  const act = async (host: HostView, kind: "sleep" | "release") => {
    const name = nameOf(host);
    if (kind === "release" && host.state === "running" && confirmRelease) {
      if (!(await confirmRelease(host, name))) return;
    }
    setPending(host.productSessionId);
    try {
      if (kind === "sleep") await sleep(host.productSessionId);
      else await release(host.productSessionId);
      toast.success(
        kind === "sleep"
          ? (zh ? `已休眠「${name}」，释放 1 个名额` : `“${name}” is asleep; one slot freed`)
          : (zh ? `已释放「${name}」的主机，对话与文件仍保留` : `Released the host of “${name}”; history and files are kept`),
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : (zh ? "操作失败，请重试" : "Action failed; try again"));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="host-capsule-root" ref={rootRef}>
      <button
        type="button"
        className={`host-capsule${full ? " is-full" : ""}${open ? " on" : ""}`}
        data-testid="host-capsule"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={zh ? "查看与管理我的主机" : "View and manage my hosts"}
        onClick={() => setOpen((value) => !value)}
      >
        <Server aria-hidden="true" />
        <span>{zh ? "主机" : "Hosts"}</span>
        <b data-testid="host-capsule-count">{overview.activeCount}/{overview.limit}</b>
        {running > 0 && <span className="host-capsule-live" aria-hidden="true" />}
      </button>
      {open && (
        <div className="host-drawer" role="dialog" aria-label={zh ? "我的主机" : "My hosts"} data-testid="host-drawer">
          <div className="host-drawer-hd">
            <div>
              <strong>{zh ? "我的主机" : "My hosts"}</strong>
              <span className="host-drawer-sub">
                {zh
                  ? `活跃 ${overview.activeCount}/${overview.limit}：运行中、启动中、待命中各占 1 个名额`
                  : `Active ${overview.activeCount}/${overview.limit}: running, starting and standby hosts each hold a slot`}
              </span>
            </div>
            <button type="button" className="host-drawer-x" aria-label={zh ? "关闭" : "Close"} onClick={() => setOpen(false)}>
              <X />
            </button>
          </div>
          {overview.hosts.length === 0 ? (
            <div className="host-drawer-empty">
              {zh ? "暂无主机。发送消息时会自动为对话启动一台。" : "No hosts yet. One starts when you send a message."}
            </div>
          ) : (
            <ul className="host-drawer-list">
              {overview.hosts.map((host) => {
                const copy = hostCopy(host.state, zh);
                const name = nameOf(host);
                const busy = pending === host.productSessionId;
                const here = sessionNames.has(host.productSessionId);
                return (
                  <li key={host.productSessionId} className="host-row" data-testid={`host-row-${host.productSessionId}`} data-host-state={host.state}>
                    <HostDot state={host.state} />
                    <div className="host-row-main">
                      <button
                        type="button"
                        className={`host-row-name${host.productSessionId === currentSessionId ? " cur" : ""}`}
                        title={zh ? "打开这个对话" : "Open this conversation"}
                        onClick={() => {
                          setOpen(false);
                          if (here) onOpenSession(host.productSessionId);
                          else onOpenElsewhere?.(host);
                        }}
                      >
                        {name}
                      </button>
                      <span className="host-row-meta">
                        <span className={`host-chip host-chip--${copy.tone}`}>{copy.label}</span>
                        <span>{host.state === "running" ? (zh ? "开始于 " : "since ") : (zh ? "最近活动 " : "active ")}{sinceLabel(host.lastActiveAt, zh)}</span>
                      </span>
                    </div>
                    <div className="host-row-acts">
                      {host.state === "idle" && (
                        <button type="button" disabled={busy} onClick={() => void act(host, "sleep")} data-testid={`host-sleep-${host.productSessionId}`}>
                          <Moon aria-hidden="true" />{zh ? "休眠" : "Sleep"}
                        </button>
                      )}
                      {host.state !== "starting" && (
                        <button type="button" className="danger" disabled={busy} onClick={() => void act(host, "release")} data-testid={`host-release-${host.productSessionId}`}>
                          <Power aria-hidden="true" />{zh ? "释放" : "Release"}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <dl className="host-legend">
            {(["running", "starting", "queued", "idle", "sleeping"] as const).map((state) => {
              const copy = hostCopy(state, zh);
              return (
                <div key={state}>
                  <dt><HostDot state={state} />{copy.label}</dt>
                  <dd>{copy.hint}</dd>
                </div>
              );
            })}
          </dl>
        </div>
      )}
    </div>
  );
}

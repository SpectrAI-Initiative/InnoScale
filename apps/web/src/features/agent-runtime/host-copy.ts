import type { HostState } from "@/api/sandbox-hosts";

/** UI-level host state including client-side quota queueing. */
export type DisplayHostState = HostState | "queued";

/**
 * The words and colours the product uses for a host. Never show the Broker's
 * own names (bound, paused…) to users.
 */
export interface HostCopy {
  label: string;
  /** One short sentence on what this state means for the user. */
  hint: string;
  tone: "running" | "starting" | "queued" | "idle" | "none";
}

export function hostCopy(state: DisplayHostState, zh: boolean): HostCopy {
  switch (state) {
    case "running":
      return {
        label: zh ? "运行中" : "Running",
        hint: zh ? "正在执行任务，占用 1 个名额，不会被自动挤掉" : "Working on a task; holds a slot and is never preempted",
        tone: "running",
      };
    case "starting":
      return {
        label: zh ? "启动中" : "Starting",
        hint: zh ? "正在准备主机或恢复现场，占用 1 个名额" : "Preparing or restoring the host; holds a slot",
        tone: "starting",
      };
    case "queued":
      return {
        label: zh ? "排队中" : "Queued",
        hint: zh ? "已进入排队，任一任务完成后自动开始" : "Queued; starts automatically when a host frees up",
        tone: "queued",
      };
    case "idle":
      return {
        label: zh ? "待命中" : "Standby",
        hint: zh ? "主机开着等你发下一句（0 秒响应），占用 1 个名额；新任务需要名额时会自动腾出" : "Warm and waiting for your next message; holds a slot and yields automatically when another task needs one",
        tone: "idle",
      };
    case "pausing":
      return {
        label: zh ? "休眠中" : "Pausing",
        hint: zh ? "正在保存现场并腾出名额，不占用活跃配额" : "Saving state and yielding its slot",
        tone: "none",
      };
    case "releasing":
      return {
        label: zh ? "释放中" : "Releasing",
        hint: zh ? "正在同步历史并释放主机，不占用活跃配额" : "Syncing history and releasing the host",
        tone: "none",
      };
    case "sleeping":
    default:
      return {
        label: zh ? "未启动" : "Off",
        hint: zh ? "对话与文件都在，不占名额；发送消息时自动启动主机" : "History and files are kept; a host starts when you send a message",
        tone: "none",
      };
  }
}

/** "3 分钟前" / "3m ago" for a host's last activity. */
export function sinceLabel(iso: string | null | undefined, zh: boolean, now = Date.now()): string {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return zh ? "刚刚" : "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return zh ? `${hours} 小时前` : `${hours}h ago`;
  return zh ? `${Math.round(hours / 24)} 天前` : `${Math.round(hours / 24)}d ago`;
}

/** "已运行 3 分 12 秒" style duration for a running host. */
export function durationLabel(iso: string | null | undefined, zh: boolean, now = Date.now()): string {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m === 0) return zh ? `${s} 秒` : `${s}s`;
  if (m < 60) return zh ? `${m} 分 ${s} 秒` : `${m}m ${s}s`;
  return zh ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

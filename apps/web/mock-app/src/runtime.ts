/**
 * Theme and language of the stand-in, driven by the shell. The official App
 * keys its tokens on `data-color-scheme` of the document root; this one does
 * the same so the shell has to deal with exactly that.
 */
import type { Locale, Theme } from "./bridge";

export type { Locale, Theme };

const STRINGS = {
  en: {
    session: "Session",
    thinking: "Thinking",
    waitingPermission: "Waiting for your permission",
    running: "Running",
    rejected: "Rejected",
    permissionTitle: "Allow this command?",
    permissionBody: "{tool} wants to run",
    allowOnce: "Allow once",
    allowAlways: "Always allow",
    reject: "Reject",
    placeholder: "Ask anything…",
    send: "Send",
    stop: "Stop",
    unreachable: "Can't connect to {server}. Retrying…",
    passwordTitle: "This server requires a password",
    passwordBody: "Enter the OpenCode server password to continue.",
    connect: "Connect",
    refused: "The server refused the connection (HTTP {status}). Retrying…",
    reconnecting: "Reconnecting…",
    palette: "Command palette — a global shortcut the App captures",
    notice: "Stand-in for the official OpenCode App · not a chat implementation",
    requestFailed: "Request failed: {message}",
    showOutput: "Show output",
    hideOutput: "Hide output",
  },
  zh: {
    session: "会话",
    thinking: "思考过程",
    waitingPermission: "等待你的授权",
    running: "运行中",
    rejected: "已拒绝",
    permissionTitle: "允许执行这个命令？",
    permissionBody: "{tool} 想要执行",
    allowOnce: "允许一次",
    allowAlways: "总是允许",
    reject: "拒绝",
    placeholder: "输入消息…",
    send: "发送",
    stop: "停止",
    unreachable: "无法连接到 {server}，正在重试…",
    passwordTitle: "这台服务器需要密码",
    passwordBody: "请输入 OpenCode 服务器密码以继续。",
    connect: "连接",
    refused: "服务器拒绝了连接（HTTP {status}），正在重试…",
    reconnecting: "正在重新连接…",
    palette: "命令面板 —— App 会捕获的全局快捷键",
    notice: "官方 OpenCode 界面的仿真替身 · 不是聊天实现",
    requestFailed: "请求失败：{message}",
    showOutput: "查看输出",
    hideOutput: "收起输出",
  },
} as const;

export type TextKey = keyof typeof STRINGS.en;

export function text(locale: Locale, key: TextKey, values: Record<string, string | number> = {}): string {
  let result: string = STRINGS[locale][key];
  for (const [name, value] of Object.entries(values)) {
    result = result.replaceAll(`{${name}}`, String(value));
  }
  return result;
}

const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Applies the scheme to the document root. Returns the function that stops following "system". */
export function applyTheme(theme: Theme): () => void {
  const media = window.matchMedia(DARK_QUERY);
  const apply = () => {
    const scheme = theme === "system" ? (media.matches ? "dark" : "light") : theme;
    document.documentElement.dataset.colorScheme = scheme;
  };
  apply();
  media.addEventListener("change", apply);
  return () => media.removeEventListener("change", apply);
}

/** Tiny inline formatter for the mock transcript: code spans and bold, nothing else. */
export function inline(source: string): string {
  const escaped = source
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return escaped
    .replaceAll(/`([^`]+)`/g, "<code>$1</code>")
    .replaceAll(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

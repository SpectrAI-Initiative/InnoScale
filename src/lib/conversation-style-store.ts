"use client";

/**
 * 对话风格：账号绑定的长期记忆。
 *
 * 历史实现用全局 key `innoscale-conversation-style`，退出登录 / 重置本地数据时
 * 会丢失，且不同账号之间会串。这里改为按账号 scope 存储（ib:u:<id>:...），
 * 并在账号切换、同页保存时通过事件通知所有监听者。
 */

import { scopeKey } from "@/lib/hooks/use-storage-scope";

export const STYLE_CHANGE_EVENT = "innoscale:style-change";
const STYLE_KEY_NAME = "conversation-style";
/** 旧版全局 key，仅用于首次迁移。 */
const LEGACY_STYLE_KEY = "innoscale-conversation-style";

/** 返回当前账号的对话风格存储 key；未登录（scope 未就绪）时返回 null。 */
export function styleStorageKey(scope: string | null): string | null {
  return scope ? scopeKey(scope, STYLE_KEY_NAME) : null;
}

/** 读取指定账号的对话风格；同时把旧版全局值迁移一次到账号 key。 */
export function readStyle(key: string | null): string {
  if (typeof window === "undefined" || !key) return "";
  try {
    const own = window.localStorage.getItem(key);
    if (own !== null) return own;
    // 首次迁移：旧全局 key 有值且账号 key 从未写过，则搬过来并清掉旧键。
    const legacy = window.localStorage.getItem(LEGACY_STYLE_KEY);
    if (legacy) {
      window.localStorage.setItem(key, legacy);
      window.localStorage.removeItem(LEGACY_STYLE_KEY);
      return legacy;
    }
  } catch {
    /* ignore */
  }
  return "";
}

/** 写入（value 为空则删除）并广播变更，让所有打开的设置页 / 对话面板同步。 */
export function writeStyle(key: string | null, value: string): void {
  if (typeof window === "undefined" || !key) return;
  try {
    const trimmed = value.trim();
    if (trimmed) window.localStorage.setItem(key, trimmed);
    else window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  window.dispatchEvent(
    new CustomEvent(STYLE_CHANGE_EVENT, { detail: { key, value: value.trim() } })
  );
}

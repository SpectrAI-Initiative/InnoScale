"use client";

import { useCallback, useEffect, useState } from "react";
import { scopeKey } from "@/lib/hooks/use-storage-scope";
import { useAuthUser } from "@/lib/hooks/use-auth";

/**
 * 六步新手引导：
 * 1 login    — 未登录，轻引导点击登录（不自动弹窗）
 * 2 rail     — 已登录后介绍左边栏
 * 3 composer — 介绍中间对话框
 * 4 research — 介绍 Deep Research 入口
 * 5 skills   — 介绍顶栏技能库 tab
 * 6 library  — 介绍顶栏文献库 tab
 *
 * 只引导一次：按账号写入 localStorage，带 v2 版本号，未来可整体重置。
 * v2：新增 research 步骤、技能库/文献库锚点改到主对话顶栏 tab。
 */
export const ONBOARDING_VERSION = "v2";
export type OnboardingStep =
  | "login" | "rail" | "composer" | "research" | "skills" | "library";

export const ONBOARDING_STEPS: OnboardingStep[] = [
  "login", "rail", "composer", "research", "skills", "library",
];

interface OnboardingState {
  version: typeof ONBOARDING_VERSION;
  done: OnboardingStep[];
  skipped: boolean;
  updatedAt: string;
}

const listeners = new Set<() => void>();
function emit() { for (const l of listeners) l(); }
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function readState(key: string | null): OnboardingState | null {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OnboardingState;
    if (parsed.version !== ONBOARDING_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 返回当前账号的存储 key；未登录时用固定的 guest scope。 */
function useOnboardingKey(): string | null {
  const { user, isAuthDisabled, isLoading } = useAuthUser();
  if (isLoading) return null;
  if (user?.id) return scopeKey(`u:${user.id}`, `onboarding-${ONBOARDING_VERSION}`);
  if (isAuthDisabled) return scopeKey("anonymous", `onboarding-${ONBOARDING_VERSION}`);
  return scopeKey("guest", "login-guide-v1");
}

export function useOnboardingState() {
  const key = useOnboardingKey();
  const [state, setState] = useState<OnboardingState | null>(null);
  const [hydrated, setHydrated] = useState(false);

  // key 变化或存储变更时重新读取；写入后 emit 会触发这里的刷新。
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setState(readState(key));
      setHydrated(true);
    });
    const unsubscribe = subscribe(() => setState(readState(key)));
    return () => {
      cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, [key]);

  const write = useCallback((next: OnboardingState) => {
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* 隐私模式忽略 */ }
    setState(next);
    emit();
  }, [key]);

  const markDone = useCallback((step: OnboardingStep) => {
    const current = readState(key) ?? {
      version: ONBOARDING_VERSION, done: [], skipped: false, updatedAt: "",
    };
    if (current.done.includes(step)) return;
    write({
      ...current,
      done: [...current.done, step],
      updatedAt: new Date().toISOString(),
    });
  }, [key, write]);

  const skipAll = useCallback(() => {
    const current = readState(key) ?? {
      version: ONBOARDING_VERSION, done: [], skipped: false, updatedAt: "",
    };
    write({ ...current, skipped: true, updatedAt: new Date().toISOString() });
  }, [key, write]);

  const reset = useCallback(() => {
    if (!key) return;
    try { localStorage.removeItem(key); } catch { /* 隐私模式忽略 */ }
    setState(null);
    emit();
  }, [key]);

  return {
    state,
    hydrated,
    done: state?.done ?? [],
    skipped: state?.skipped ?? false,
    markDone,
    skipAll,
    reset,
  };
}

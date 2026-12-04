/**
 * 本地验证专用：首次进入工作空间时灌入演示数据。
 * - Deep Research 会话走 /api/deep-research/sessions（带幂等标题检查）
 * 用 workspace 级标记保证只 seed 一次；用户之后的新建/删除不会被覆盖。
 *
 * Agent 会话不再灌入演示数据：对话由沙箱内的 OpenCode 执行，本地写不出可用的会话。
 */
const DR_SEED_FLAG = "ib-demo-dr-seeded:v1";

/** 演示数据同样按账号隔离；key 带 scope 前缀，登录账号默认不灌入演示数据。 */
function scoped(scope: string, key: string): string {
  return `ib:${scope}:${key}`;
}

/** 异步 seed Deep Research 会话。带幂等标题检查。 */
export async function seedDeepResearch(scope: string, workspaceId: string): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    const key = scoped(scope, `${DR_SEED_FLAG}:${workspaceId}`);
    if (localStorage.getItem(key)) return;
    const res = await fetch(`/api/deep-research/sessions?workspaceId=${encodeURIComponent(workspaceId)}`);
    if (!res.ok) return;
    const list = (await res.json()) as Array<{ title?: string }>;
    if (!list.some((s) => s.title === "MARS: Multi-scale...")) {
      const created = await fetch("/api/deep-research/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, title: "MARS: Multi-scale..." }),
      });
      if (!created.ok) return; // 失败则下次再试
    }
    // 本地演示模式：把 MARS 会话填充为完整的「已完成」研究报告，避免展示 Failed。
    // 后端仅在本地验证模式（AUTH_MODE=disabled）下生效；内容均标注为演示数据。
    try {
      await fetch("/api/deep-research/demo-seed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId }),
      });
    } catch {
      // 演示 seed 失败不影响主流程
    }
    localStorage.setItem(key, "1");
    // 让左栏重新拉取 DR 列表
    window.dispatchEvent(new CustomEvent("deep-research-updated"));
  } catch {
    // 后端不可用时跳过，下次进入重试
  }
}

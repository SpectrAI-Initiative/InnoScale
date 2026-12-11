/**
 * 从 main 分支搬运的纯函数部分，去掉了对 `ai` 包 UIMessage 的依赖（Vite 前端不装 ai SDK）。
 * Deep Research / 最终报告的算力展示只需要 readReplyUsage / formatReplyUsage。
 */
export type ReplyUsage =
  | { status: "settled"; tokens: number; credits: number }
  | { status: "pending"; tokens?: number; credits?: number };

export function readReplyUsage(metadata: unknown): ReplyUsage | undefined {
  if (!metadata || typeof metadata !== "object" || !("billingUsage" in metadata)) return;
  const usage = (metadata as { billingUsage?: unknown }).billingUsage;
  if (!usage || typeof usage !== "object" || !("status" in usage)) return;
  const u = usage as { status?: unknown; tokens?: unknown; credits?: unknown };
  if ((u.status === "settled" || u.status === "pending") && "tokens" in u && "credits" in u
    && typeof u.tokens === "number" && Number.isSafeInteger(u.tokens) && u.tokens >= 0
    && typeof u.credits === "number" && Number.isSafeInteger(u.credits) && u.credits >= 0) {
    return { status: u.status, tokens: u.tokens, credits: u.credits } as ReplyUsage;
  }
  if (u.status === "pending") return { status: "pending" };
}

export function formatReplyUsage(usage: ReplyUsage | undefined): string | undefined {
  return usage?.credits === undefined ? undefined : `已消耗 ${usage.credits.toLocaleString()} 算力`;
}

export const MAX_STORED_AGENT_SESSION_NAME = 80;

/**
 * 从用户第一条提问中提取简洁的任务名。
 * 纯文本提取，不依赖模型调用：去掉常见请求前缀，取第一个完整分句，
 * 并限制长度，保证侧栏窄列能完整显示。
 */
export function deriveSessionTitle(input: string, maxLength = 14): string {
  const cleaned = input
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/[#>*_~\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "新任务";

  const firstClause = cleaned.split(/[，,。！？!?；;\n]/)[0]?.trim() || cleaned;
  let core = firstClause;
  // 前缀可能叠加（“帮我分析一下…”），循环剥离到稳定。
  for (let i = 0; i < 3; i += 1) {
    const next = core
      .replace(/^(请帮我|帮我|麻烦帮我|麻烦|我想|我要|请问|能不能|可以帮我|帮忙|研究一下|分析一下)/i, "")
      .replace(/^(一下|一个)/, "")
      .trim();
    if (next === core) break;
    core = next;
  }
  core = core || firstClause;
  return core.length > maxLength ? `${core.slice(0, maxLength)}…` : core;
}

/** Keep the complete task name visible in the conversation header. */
export function deriveAgentSessionTitle(input: string): string {
  return deriveSessionTitle(input, Infinity);
}

/** 只有默认名（新对话 / 新对话1 …，兼容历史 任务N）才允许被首条提问自动覆盖。 */
export function isDefaultSessionName(name: string | undefined): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  return /^新对话\d*$/.test(trimmed) || /^任务\d+$/.test(trimmed);
}

/** 深度研究的默认名判断：新命名「新研究 / 新研究N」，同时兼容历史「研究N」「任务N」。 */
export function isDefaultResearchName(name: string | undefined): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  return /^新研究\d*$/.test(trimmed) || /^研究\d+$/.test(trimmed) || /^任务\d+$/.test(trimmed);
}

/** 按已有名称推导下一个「新研究 / 新研究N」，用于新建深度研究的初始名。
 *  2026-12-17：与对话命名对齐，从 1 起找第一个空位，避免历史高峰值导致跳号。 */
export function nextResearchName(names: Array<string | undefined>): string {
  const used = new Set<number>();
  let hasBase = false;
  for (const name of names) {
    const trimmed = name?.trim() ?? "";
    if (trimmed === "新研究") { hasBase = true; continue; }
    const match = trimmed.match(/^新研究(\d+)$/);
    if (match) used.add(parseInt(match[1], 10));
  }
  if (!hasBase && used.size === 0) return "新研究";
  let n = 1;
  while (used.has(n)) n += 1;
  return `新研究${n}`;
}

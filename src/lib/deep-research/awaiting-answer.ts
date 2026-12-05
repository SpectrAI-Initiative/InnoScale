/**
 * 判断研究员在正文里是否「真的在等用户回答」。
 *
 * 背景：会话后端有权威状态 awaiting_user_confirmation（会配 checkpoint 卡片）。
 * 但有些 Ambiguity Gate 场景下后端仍是 running，研究员直接在正文末尾提问。
 * 早期实现用正则扫全文，会把「研究计划文档里描述未来确认环节」误判成当前在提问：
 * 例如正文第 7 节写「请回复：① 选择方案 A/B/C…」，紧接着
 * 「立即动作：本次仅下发 M2 任务，与你的澄清答复并行、互不阻塞」
 * ——这种明显仍在推进，不是等待用户。
 *
 * 规则：
 * 1. 只看消息末尾的提问（真正的等待提问出现在结尾），不扫全文；
 * 2. 提问之后（含同一末尾段落）若出现「继续推进」措辞，判为非等待；
 * 3. 命中明确发问句才判为等待。
 */

const ASK_PATTERN =
  /(?:请回复|请你回复|请你确认|请确认|需要你确认|请你选择|请选择|选项\s*[ABC]|回答.{0,12}(?:澄清问题|问题)|等待你的确认|需要你的回答|请告诉我你的选择|请给出你的决定)/i;

// 这些表述出现在提问附近时，说明研究仍在推进（提问只是计划文档里的描述）。
const CONTINUE_PATTERN =
  /(?:立即动作|本次仅下发|仅下发|已下发|并行|互不阻塞|继续执行|继续推进|研究将继续|任务已启动|正在检索|正在执行|下一步将|随后将)/i;

const TAIL_LENGTH = 1200;

// 用于定位「问题块」开头的引导句。不能用 ASK_PATTERN 的最后一次命中，
// 因为问题正文里还会出现「回答第 3 节澄清问题」这类嵌套表述。
const QUESTION_INTRO_PATTERN =
  /(?:请回复|请你回复|请你确认|请确认|需要你确认|请你选择|请选择|等待你的确认|需要你的回答|请告诉我你的选择|请给出你的决定)/i;

export function messageNeedsUserAnswer(content: string): boolean {
  const text = String(content ?? "").trim();
  if (!text) return false;

  // 从末尾往前找最后一句发问：真正的等待提问一定在消息结尾附近。
  const tail = text.slice(-TAIL_LENGTH);
  const askMatches = [...tail.matchAll(new RegExp(ASK_PATTERN.source, "gi"))];
  if (askMatches.length === 0) return false;

  const lastAsk = askMatches[askMatches.length - 1];
  const askIndex = lastAsk.index ?? 0;

  // 发问之后的内容如果还在说「继续执行 / 并行推进」，说明不是停下等回复。
  const afterAsk = tail.slice(askIndex + lastAsk[0].length);
  if (CONTINUE_PATTERN.test(afterAsk)) return false;

  // 发问必须靠近末尾（后面最多允许一小段落款/说明），否则是文档中间的章节描述。
  const remaining = text.length - (text.length - tail.length + askIndex + lastAsk[0].length);
  if (remaining > 320) return false;

  return true;
}

/**
 * 从等待回复的消息末尾抽出「真正要用户回答的问题」，用于渲染问题卡片。
 * 只取最后一次发问之后的内容，避免把正文里的文献摘要、风险表当问题。
 */
export function extractPendingQuestions(content: string): string[] {
  const text = String(content ?? "").trim();
  if (!text) return [];

  const tail = text.slice(-TAIL_LENGTH);
  const introMatches = [...tail.matchAll(new RegExp(QUESTION_INTRO_PATTERN.source, "gi"))];
  const intro = introMatches[introMatches.length - 1];
  const afterAsk = intro
    ? tail.slice((intro.index ?? 0) + intro[0].length)
    : tail;

  // 按行切分，挑出编号项、带问号的句子或短小的选择/澄清句。
  const rawLines = afterAsk
    .split(/\n+/)
    .map((line) => line.trim().replace(/^[#>*\s]+/, ""))
    .filter(Boolean);

  const questions: string[] = [];
  for (const line of rawLines) {
    if (line.length > 240) continue;
    if (/(?:确认后|回答后|收到后|收到答复后).{0,10}(?:继续|开始|推进|放行)/.test(line)) continue;
    const numbered = /^(?:[（(]?\d+[）).、]|[①②③④⑤⑥⑦⑧⑨⑩]|[-•])\s*/.test(line);
    const asky = /[？?]/.test(line) || /(?:选择|确认|回答|告诉我|采用|后端|样本|格式|交付)/.test(line);
    if (!numbered && !asky) continue;
    const cleaned = line.replace(/^(?:[（(]?\d+[）).、]|[①②③④⑤⑥⑦⑧⑨⑩]|[-•])\s*/, "").trim();
    if (cleaned.length < 4) continue;
    questions.push(cleaned);
    if (questions.length >= 6) break;
  }

  if (questions.length > 0) return questions;

  // 没有明显分行时，退化为发问后的最后一句完整句。
  const sentence = afterAsk
    .split(/[。！？!?；;]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8 && s.length <= 240)
    .pop();
  return sentence ? [sentence] : [];
}

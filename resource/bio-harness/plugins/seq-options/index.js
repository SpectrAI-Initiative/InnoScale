// seq-options v10 (opencode 2.1.4 server plugin): sequential, one-at-a-time option judgement for proposition MCQs.
//
// Builds on v9 (bio21):
//   - Preserves 100% of eval mode (BIOAGENT_SEQ_OPTIONS=1 on staged solver-prompt.txt), surgical
//     `redactVerdictText()` (0 FP on scientific tables), `verifyReadyMaxCalls=58`, persistent
//     pressure-reveal & `session.compaction` survival, `[A-J]`, CN `{0,35}`, 3-layer blind verifier
//     isolation, Winsorized `getEstReqS()`, sustained 2-of-3 slow-reveal @115s, `revealAllAt=0.78`,
//     structured ledger + <=2-check tie-breaker, and bio21's `countUndeclared`/`UNDECLARED_COUNT_NOTE`
//     detector + switch (`BIOAGENT_UNDECLARED_COUNT`).
//   - Adds native per-session conversation-mode 5-step sequential review (`conversationSeqOptions: true`,
//     env override `BIOAGENT_CONV_SEQ_OPTIONS=0|1`): parses proposition MCQs directly from the first
//     user message (structured `[Options]:` or natural `A./B./C.` lists) without requiring
//     `solver-prompt.txt` or `BIOAGENT_SEQ_OPTIONS=1` (zero coupling to `budget-guard`), never mutates
//     stored user history (ephemeral KV-cache-stable masking in `session.hook("context")`), and keeps
//     full 3-layer blind verifier isolation and zero overhead on non-MCQ sessions.
//
// Generic structure only; never reads question IDs or entities.
import { readFileSync, writeFileSync, rmSync, mkdirSync, existsSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

export const DEFAULT_REVEAL_ALL_AT = 0.78
export const DEFAULT_PACE_MIN_SPENT = 2
export const DEFAULT_PACE_FACTOR = 2.0
export const DEFAULT_SLOW_REVEAL_EST_REQ_S = 115
export const DEFAULT_SLOW_TURN_THRESHOLD_S = 100
export const DEFAULT_SLOW_TURN_MIN_COUNT = 2
export const DEFAULT_VERIFY_READY_MAX_CALLS = 58
export const DEFAULT_INACTIVE_REMIND_AT_CALL = 0
export const formatInactiveVerifierReminder = (hasFigs) =>
  hasFigs
    ? "[seq-options] Verification reminder (call 12): you have not run a blind `verifier` yet. Build a single high-DPI labeled panel `--montage` PNG (via `bio_tools.py zoom --boxes ... --montage`) and dispatch a blind `verifier` subagent with the exact question, <=2 images (overview + montage), and local workspace paper/text paths (never draft answers or verdicts)."
    : "[seq-options] Verification reminder (call 12): you have not run a blind `verifier` yet. Dispatch a blind `verifier` subagent with the exact question and relevant local workspace files/paper paths (never draft answers or verdicts) while ample budget remains."

export function hasWorkspaceFiguresInDir(dir) {
  const imgRe = /\.(?:png|jpe?g|webp|tiff?|gif)$/i
  for (const d of [dir, join(dir, "images")]) {
    try {
      if (readdirSync(d).some((f) => imgRe.test(f))) return true
    } catch {}
  }
  return false
}
export const VERIFY_READY_TAG = "[verify-ready]"
export const VERDICT_FILE_RE = /(?:option_verdicts|\.seq-options-verdicts)/i
export const VERDICT_WILDCARD_RE = /(?:(?:^|[\s"'`\/])\*\.md\b|(?:cat|head|tail|less|more|grep|rg|awk|sed)\b[^\n]*\*\.md\b)/i
export const VERDICT_DENY_MSG =
  "[seq-options] Blind verifier isolation: non-primary sessions cannot access option_verdicts.md. Judge every option independently from primary workspace files, figures, and literature."
export const REDACTED_VERDICT_LINE = "[seq-options] Redacted primary session verdict scratch content."
export const FORMAT_REMINDER =
  "Format check: emit the final answer strictly matching the exact option letter(s) and output template specified in [Output format] (no extra alternatives or malformed tags)."
export const FORMAT_REMINDER_NATURAL =
  "Format check: emit the final answer strictly matching the exact option letter(s) and requested format (no extra alternatives or contradictions)."

const MARK_START = "[Options]:"
const MARK_END = "Please first provide the analysis process"
const PLACEHOLDER = "[Options]:\n(SEQ-OPTIONS: the harness shows the answer options in this message, one at a time.)\n\n"
const FILE_NOTE = "[Options]:\n(The answer options are shown one at a time in the task message, not in this file. Follow the instructions there.)\n\n"
const BLIND = "（本题的选择要求暂不显示：请先逐项判断每个选项陈述本身是否成立，全部判定后会显示选择要求。）"

const OPTION_START = /(^|\n)[ \t]*["“']?(?:选项\s*)?[(（]?([A-J])[)）]?[ \t]*[\.．、，,:：。)）]/g
// Stricter delimiter for natural-layout conversation prompts (no `[Options]:` header):
// excludes `A:` / `A,` / `A。` which collide with figure legends, reagent/dataset lists, and prose,
// while supporting CN no-space `A.处理组` and markdown bold `**A.** ` / bullet `- A. `.
const NATURAL_OPTION_START = /(^|\n)[ \t]*(?:[-*][ \t]+)?["“']?(?:\*\*)?(?:选项\s*)?(?:([A-J])(?:\.(?:\*\*[ \t]*|[ \t]+|(?=[\u4e00-\u9fff]))|\)(?:\*\*[ \t]*|[ \t]+)|[．、）](?:\*\*[ \t]*|[ \t]*))|\(([A-J])\)(?:\*\*[ \t]*|[ \t]+)|（([A-J])）(?:\*\*[ \t]*|[ \t]*))/g
const INLINE_OPTION_START = /(^|[。！？!?;；\n\s])["“']?([A-J])\.\s+/g
const NATURAL_MCQ_CUE =
  /(?:以下|下列|上述)[^。！？!?\n]{0,28}?(?:正确|错误|不正确|不恰当|不符合|符合|成立|不成立|合理|不合理|有误|准确|不准确)[^。！？!?\n]{0,12}?的(?:是|有)|(?:哪(?:一?项|些|几个|个)|选出|请选择|选择(?:以下|下列|上述)|判断(?:以下|下列|上述)|单选|多选|不定项)|\b(?:which\s+(?:of\s+the\s+following|these|statement|statements|option|options|conclusion|conclusions|one|ones)|(?:select|choose|identify|mark)\s+(?:all|the\s+(?:correct|incorrect|true|false|valid|right|ones?)))\b/i
const NON_MCQ_TASK_CUE =
  /(?:修改建议|改进方案|润色|改写|重写|翻译|译成|译为|校对|勘误|指出并修改|教学解析|命题陷阱|出题|改编|补(?:写)?单测|单元测试|代码实现|重构|简述|阐述|说明理由|解释原因|说明原因|分子机制|如何设计|实验设计|核查[^\n。！？!?]{0,24}?是否[^\n。！？!?]{0,16}?并|检查[^\n。！？!?]{0,24}?并给出|\b(?:rewrite|polish|translate|proofread|edit\s+accordingly|fix\s+(?:any\s+)?(?:factual\s+)?errors?|teaching\s+explanation|distractor|refactor|implement|write\s+(?:unit\s+)?tests?|suggest\s+improvements?|explain\s+(?:why|how|the\s+mechanism)|describe\s+how|propose\s+an?\s+experiment)\b)/i
const SUBAGENT_SYS_RE = /\b(?:subagent\s+spawned\s+by\s+another\s+session|independent\s+scientific\s+reviewer\s+and\s+falsifier)\b/i
const SYNTHETIC_USER_RE = /^\s*(?:\[(?:budget|harness|seq-options)\]|<conversation-checkpoint\b)/i
const TRAILING_SYNTHETIC_LINES_RE = /(?:(?:\r?\n)+\[(?:budget|harness|seq-options)\][^\n]*)+$/
const BUDGET_FINALIZE_OR_LOCK_RE = /\[budget\][^\n]*(?:Time or model-call budget is running low|write your complete final answer|Tool calls are locked|FINALIZE|HARD LOCK|Tools are now removed|Output ONLY the final answer|No new tool calls|Stop calling tools|budget exhausted|Stop tool calls)/i

const VERDICT_LINE = /^[ \t>#*-]*(?:\d+\.[ \t]+)?(?:`|\*\*){0,2}(?:(?:option|选项)[ \t]*)?([A-J])(?:`|\*\*){0,2}[ \t]*[:：][ \t]*(?:`|\*\*){0,2}(true|false|正确|错误|不正确|对|错|[tf](?![a-z]))(?:`|\*\*){0,2}(?:[ \t]*[|｜:：,，\-–—(（][ \t]*|[ \t]+|$)(.*)$/i
const VERDICT_ATTEMPT = /^[ \t>#*-]*(?:\d+\.[ \t]+)?(?:`|\*\*){0,2}(?:(?:option|选项)[ \t]*)?([A-J])(?:`|\*\*){0,2}(?:[ \t]*[:：\-–—|｜]|[ \t]+(?:true|false|正确|错误|不正确|对|错|yes|no|supported|unsupported|valid|invalid|correct|incorrect|uncertain|maybe)\b)/i
const HAS_CJK = /[\u4e00-\u9fff]/

const NOUN = "(?:说法|推论|结论|论断|描述|叙述|表述|分析|解释|观点|陈述|推导|解读|推断|论述|判断|选项|statement|conclusion|inference|interpretation|claim|option)s?"
const CN_PRED = "(?:正确|错误|不正确|不对|不准确|准确|有误|不符合|符合|一致|不一致|矛盾|相悖|合理|不合理|成立|不成立|严谨|不严谨|严密|支撑|支持|不支持|得出|推导得出|可由)"
const EN_PRED = "(?:not\\s+(?:correct|true|accurate|valid|supported|consistent)|correct|incorrect|true|false|accurate|inaccurate|valid|invalid|supported|unsupported|consistent|inconsistent|wrong|untrue)"
const PRED = `(?:${CN_PRED}|\\b${EN_PRED}\\b)`
const ASK = new RegExp(
  `(?:${NOUN})[^。！？!?；;\\n]{0,35}?(?:${PRED})` +
  `|(?:${PRED})[^。！？!?；;\\n]{0,12}?(?:的\\s*)?(?:是|有|为|一项|选项|${NOUN})` +
  `|\\b(?:which\\s+of\\s+(?:the\\s+following|these)|select\\s+(?:all|the\\s+ones?)\\s+that)\\b[^。！？!?；;\\n]{0,80}?\\b${EN_PRED}\\b`,
  "i"
)
const SUPERLATIVE = /(?:最(?:为)?(?:不)?(?:正确|合理|准确|符合|恰当|贴切|可能|接近)|\b(?:most|best|least)\b)/i
const QUESTION_CUE = /[？?]|请问|判断|选择|选出|回答|排序|哪|什么|\b(?:which|what|select|choose)\b/i
const OPEN_ENDED_CUE = /(?:简述|阐述|说明理由|解释原因|说明原因|如何设计|请分析|论述理由|简答|\b(?:explain\s+why|describe\s+how|briefly\s+explain|justify\s+your|discuss\s+why|summarize\s+how|propose\s+an?\s+experiment)\b)/i
const CHOICE_CUE = /(?:哪|选|以下|下列|项|选项|\b(?:which|select|choose|following|option|options)\b)/i

export const CARD_TAIL = /^(?:(?:please\s+)?(?:select|choose)\s+(?:all\s+that\s+apply|one(?:\s+or\s+more)?|the\s+(?:correct|right)\s+option[s]?)|请(?:选择|选出)(?:所有|全部)?(?:正确|错误|符合|不正确)?的?(?:选项|一项|答案))[\s。！？!?.（）()]*$/i
const BARE_TAG = /^(?:多选|单选|select\s+all(?:\s+that\s+apply)?|multiple\s+choice|single\s+choice)[\s。！？!?.]*$/i
const TRAIL_TAG = /(?:[\s。！？!?；;：:（）()]|多选|单选)+$/
const LEAD_TAG = /^(?:[？?。！!；;：:（）()\s]|多选|单选)*/
const SENT_SPLIT = /(?:[。！？!?；;\n]+|(?<!\b(?:Fig|Figs|Tab|No|Vol|Ref|Eq|Dr|Mr|Ms|Mrs|Prof|Suppl))\.(?=\s+[A-Z][a-z]))/

export const MULTI_CUE = /多选|多项|（多选）|\(多选\)|有哪些|正确的有|不正确的有|错误的有|select\s+all|which\s+statements/i
export const SINGLE_EXPLICIT = /单选|（单选）|\(单选\)|哪一项|最正确的一项|最准确的一项|which\s+one/i

const TAIL_INSTRUCTION_RE = /\r?\n\s*\r?\n(?=\s*(?:Please\s+first\s+provide|Strictly\s+output|All\s+original\s+image|\[Output\s+format\]|请先给出|请给出|请严格|严格按照|注意[：:]|输出格式|返回格式|\{\s*"analysis"))/i
const SINGLE_NL_TAIL_RE = /\r?\n(?=[ \t]*(?:\[(?:budget|harness|seq-options)\]|Please\s+first\s+provide|Strictly\s+output|All\s+original\s+image|\[Output\s+format\]|Note[：:]|Additional\s+context[：:]|附图在|请先分析|请给出|请用(?:中文|英文)作答|输出格式))/i

function msgTextOf(m) {
  if (!m || typeof m !== "object") return ""
  if (typeof m.content === "string") return m.content
  if (!Array.isArray(m.content)) return ""
  const out = []
  for (const p of m.content) {
    if (!p) continue
    if (typeof p === "string") { out.push(p); continue }
    if (p.type === "text" && typeof p.text === "string") { out.push(p.text); continue }
    if (p.type === "tool-result") {
      const r = p.result
      if (typeof r === "string") out.push(r)
      else if (r && typeof r.value === "string") out.push(r.value)
      else if (r && Array.isArray(r.value)) {
        for (const sub of r.value) {
          if (sub && typeof sub.text === "string") out.push(sub.text)
        }
      }
    }
  }
  return out.join("\n")
}

function isRealUserMessage(m) {
  if (!m || typeof m !== "object" || m.role !== "user") return false
  const txt = msgTextOf(m)
  if (!txt.trim()) return false
  if (SYNTHETIC_USER_RE.test(txt)) return false
  return true
}

export function findLastRealUserMessage(messages) {
  if (!Array.isArray(messages)) return { idx: -1, text: "", key: null, userCount: 0 }
  let idx = -1
  let userCount = 0
  for (let i = 0; i < messages.length; i++) {
    if (isRealUserMessage(messages[i])) {
      idx = i
      userCount += 1
    }
  }
  if (idx < 0) return { idx: -1, text: "", key: null, userCount: 0 }
  const m = messages[idx]
  const text = msgTextOf(m).replace(TRAILING_SYNTHETIC_LINES_RE, "")
  const key = (typeof m.id === "string" && m.id) ? `id:${m.id}` : `txt:${text}`
  return { idx, text, key, userCount }
}

export const findLastUserMessage = findLastRealUserMessage

function isSubagentSystemPrompt(ev) {
  if (!ev || typeof ev !== "object") return false
  // OpenCode 2.4.3 passes system prompts in top-level `ev.system` (string or array).
  if (typeof ev.system === "string" && SUBAGENT_SYS_RE.test(ev.system)) return true
  if (Array.isArray(ev.system)) {
    for (const s of ev.system) {
      const t = typeof s === "string" ? s : (s && typeof s.text === "string" ? s.text : "")
      if (t && SUBAGENT_SYS_RE.test(t)) return true
    }
  }
  if (Array.isArray(ev.messages)) {
    for (const m of ev.messages) {
      if (!m || m.role !== "system") continue
      if (SUBAGENT_SYS_RE.test(msgTextOf(m))) return true
    }
  }
  return false
}

function hasBudgetFinalizeOrLock(messages) {
  if (!Array.isArray(messages)) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || (m.role !== "user" && m.role !== "tool")) continue
    if (BUDGET_FINALIZE_OR_LOCK_RE.test(msgTextOf(m))) return true
  }
  return false
}

/**
 * The conversation's own text, for the modes that have no solver-prompt.txt.
 * Only user turns are read: what the model already wrote must not decide
 * whether it is reminded of the selection rule.
 */
export function userTextOf(messages) {
  if (!Array.isArray(messages)) return ""
  const out = []
  for (const m of messages) {
    if (!m || typeof m !== "object" || m.role !== "user") continue
    const c = m.content
    if (typeof c === "string") { out.push(c); continue }
    if (!Array.isArray(c)) continue
    for (const part of c) {
      if (part && part.type === "text" && typeof part.text === "string") out.push(part.text)
    }
  }
  return out.join("\n")
}

export function firstUserTextOf(messages) {
  if (!Array.isArray(messages)) return ""
  const m = messages.find((msg) => msg && typeof msg === "object" && msg.role === "user")
  if (!m) return ""
  if (typeof m.content === "string") return m.content
  if (!Array.isArray(m.content)) return ""
  return m.content
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
}

/**
 * Whether a turn asks for every statement that holds rather than the single
 * best one. An explicit single-answer cue wins: "哪一项" with a list of
 * statements is still one letter.
 */
export function wantsEveryLetter(text) {
  if (typeof text !== "string" || !text) return false
  return MULTI_CUE.test(text) && !SINGLE_EXPLICIT.test(text)
}

/**
 * An options block: the bracketed heading the cases use, or a run of lettered
 * lines for the formats that have no heading.
 */
export function hasOptionBlock(text) {
  if (typeof text !== "string" || !text) return false
  if (/^\s*\[Options\]\s*:?/m.test(text)) return true
  return (text.match(/^\s*[A-H][.、)]\s+\S/gm) || []).length >= 3
}

/**
 * The question comes with options but never says how many to pick.
 */
export const COUNT_PREAMBLE =
  /may\s+be\s+(?:either\s+)?single[- ]choice\s+or\s+multiple[- ]choice|单选或多选|不定项|可能(?:是|为)单选/i
export const LIST_JUDGEMENT =
  /(?:下列|以下|上述)[^。\n]{0,24}(?:正确|错误|不正确|不恰当|不符合|符合|属于)[^。\n]{0,8}的(?:是|有)/

export function countUndeclared(text) {
  if (typeof text !== "string" || !text) return false
  if (!hasOptionBlock(text)) return false
  if (SINGLE_EXPLICIT.test(text)) return false
  if (MULTI_CUE.test(text)) return false
  return COUNT_PREAMBLE.test(text) || LIST_JUDGEMENT.test(text)
}

/**
 * Find where an options block ends after the start of its final option line,
 * stopping cleanly before any trailing paragraph (user notes, file paths,
 * formatting instructions) while preserving indented sub-bullets inside the last option
 * and rejecting stray repeated `A.` paragraphs after the last option.
 */
function findOptionTailEnd(text, lastOptStart, lastOptLetter = "D") {
  const afterLast = text.slice(lastOptStart)
  let cut = text.length
  const mTail = TAIL_INSTRUCTION_RE.exec(afterLast)
  if (mTail) cut = Math.min(cut, lastOptStart + mTail.index)
  const mSingle = SINGLE_NL_TAIL_RE.exec(afterLast)
  if (mSingle) cut = Math.min(cut, lastOptStart + mSingle.index)
  const nextLetter = String.fromCharCode(lastOptLetter.charCodeAt(0) + 1)
  const nextOptRe = new RegExp(`^[ \\t]*(?:[-*][ \\t]+)?["“']?(?:\\*\\*)?(?:选项\\s*)?[(（]?${nextLetter}[)）]?[ \\t]*[.．、)）]`)
  const indentedSubRe = /^[ \t]{2,}[-*•\d]/
  const blankRe = /\r?\n[ \t]*\r?\n/g
  let bm
  while ((bm = blankRe.exec(afterLast)) !== null) {
    const rest = afterLast.slice(bm.index + bm[0].length)
    if (!rest.trim()) break
    if (indentedSubRe.test(rest)) continue
    if (nextOptRe.test(rest)) continue
    cut = Math.min(cut, lastOptStart + bm.index)
    break
  }
  return cut
}

/**
 * Parse a proposition MCQ directly from a user conversation message, supporting both
 * structured `[Options]:` prompts and natural newline-separated `A. / B. / C.` lists.
 * Returns null for non-MCQ, open-ended, editing/review/translation, coding, sequence, or superlative prompts.
 */
export function extractConversationMCQ(text) {
  if (typeof text !== "string" || !text.trim()) return null

  const start = text.indexOf(MARK_START)
  if (start >= 0) {
    const preOptions = text.slice(0, start)
    if (!NON_MCQ_TASK_CUE.test(preOptions)) {
      let end = text.indexOf(MARK_END, start)
      if (end < 0) {
        const bodyStart = start + MARK_START.length
        const bodySlice = text.slice(bodyStart)
        const optMarks = [...bodySlice.matchAll(OPTION_START)]
        let lastOptPos = start
        let lastOptLetter = "D"
        if (optMarks.length >= 2) {
          let runEndMark = null
          for (let i = 0; i < optMarks.length; i++) {
            if (optMarks[i][2] !== "A") continue
            let cur = optMarks[i]
            let count = 1
            for (let j = i + 1; j < optMarks.length; j++) {
              const expected = String.fromCharCode(65 + count)
              if (optMarks[j][2] === expected) { cur = optMarks[j]; count += 1 }
              else break
            }
            if (count >= 2) { runEndMark = cur; break }
          }
          if (runEndMark) {
            lastOptPos = bodyStart + runEndMark.index + runEndMark[1].length
            lastOptLetter = runEndMark[2]
          }
        }
        end = findOptionTailEnd(text, lastOptPos, lastOptLetter)
      }
      const block = text.slice(start, end)
      const body = block.slice(MARK_START.length)
      const parsed = parseOptions(body, false)
      if (parsed && parsed.letters.length >= 2) {
        const qi = text.lastIndexOf("[Question text]:", start)
        const region = text.slice(qi >= 0 ? qi : 0, start).trimEnd()
        const ask = extractAsk(region)
        if (ask) {
          const isMultiCue = MULTI_CUE.test(region)
          const isSingleExplicit = SINGLE_EXPLICIT.test(region) && !isMultiCue
          return {
            layout: "structured",
            region,
            block,
            blockStart: start,
            blockEnd: end,
            letters: parsed.letters,
            options: parsed.options,
            ask,
            isMultiCue,
            isSingleExplicit,
          }
        }
      }
    }
  }

  // Natural-layout path (no `[Options]:` heading): strict delimiters + explicit MCQ cue + reject non-MCQ task verbs.
  const marks = [...text.matchAll(NATURAL_OPTION_START)]
  if (marks.length < 3) return null
  const letterOf = (m) => m[2] || m[3] || m[4]
  let bestRun = null
  for (let i = 0; i < marks.length; i++) {
    if (letterOf(marks[i]) !== "A") continue
    const run = [marks[i]]
    for (let j = i + 1; j < marks.length; j++) {
      const expected = String.fromCharCode(65 + run.length)
      if (letterOf(marks[j]) === expected) run.push(marks[j])
      else break
    }
    if (run.length >= 3) bestRun = run
  }
  if (!bestRun) return null

  const firstMark = bestRun[0]
  const blockStart = firstMark.index + firstMark[1].length
  const lastMark = bestRun[bestRun.length - 1]
  const lastOptStart = lastMark.index + lastMark[1].length
  const lastOptLetter = letterOf(lastMark)
  const blockEnd = findOptionTailEnd(text, lastOptStart, lastOptLetter)
  const block = text.slice(blockStart, blockEnd)
  const parsed = parseOptions(block, true)
  if (!parsed || parsed.letters.length < 3) return null

  const region = text.slice(0, blockStart).trimEnd()
  if (NON_MCQ_TASK_CUE.test(region)) return null
  if (!NATURAL_MCQ_CUE.test(region)) return null
  const ask = extractAsk(region)
  if (!ask) return null
  const isMultiCue = MULTI_CUE.test(region)
  const isSingleExplicit = SINGLE_EXPLICIT.test(region) && !isMultiCue
  return {
    layout: "natural",
    region,
    block,
    blockStart,
    blockEnd,
    letters: parsed.letters,
    options: parsed.options,
    ask,
    isMultiCue,
    isSingleExplicit,
  }
}

/**
 * Deliberately says nothing about how many letters to produce. Telling a model
 * the answer "may well be more than one" is right for a question that asked for
 * every statement and wrong for single-answer questions with identical wording;
 * what both need is that no option goes unexamined.
 */
export const UNDECLARED_COUNT_NOTE =
  "[harness] This question does not say how many options to pick, so the count is something you work " +
  "out rather than assume: it may be one letter or several. Judge each option on its own against the " +
  "evidence and record a verdict for every one of them -- finding one option that fits never settles " +
  "the others, and stopping early is how options get missed. Then build the final answer mechanically " +
  "from those verdicts: every letter you judged on the asked-for side goes in, and no letter you judged " +
  "on the other side does. Before the final answer write one line " +
  "`criterion -> per-option verdicts -> final letters`, and if they disagree, fix the answer, not the line."

export const MULTI_SELECT_NOTE =
  "[harness] This question asks for every statement that holds, so its answer is a set of letters and " +
  "may well be more than one. Judge each option on its own against the evidence -- one option being " +
  "clearly right never settles the rest -- and build the final set mechanically from those verdicts: " +
  "every letter you judged on the asked-for side goes in, none that you judged on the other side does. " +
  "Before the final answer write one line `criterion -> marked letters -> final letters`, and if the " +
  "three disagree, fix the answer, not the line."

const medianOf = (arr) => {
  if (!arr.length) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function referencesVerdictsFile(event) {
  if (!event || typeof event !== "object") return false
  const bag = [
    event.pattern,
    event.resource,
    event.filePath,
    event.file_path,
    event.path,
    event.file,
    event.command,
    event.cmd,
    event.script,
  ]
  for (const sub of [event.args, event.input, event.state && event.state.input]) {
    if (!sub || typeof sub !== "object") continue
    bag.push(
      sub.filePath,
      sub.file_path,
      sub.path,
      sub.file,
      sub.pattern,
      sub.resource,
      sub.include,
      sub.glob,
      sub.command,
      sub.cmd,
      sub.script
    )
  }
  for (const v of bag) {
    if (typeof v === "string" && (VERDICT_FILE_RE.test(v) || VERDICT_WILDCARD_RE.test(v))) return true
  }
  return false
}

const normStr = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase()

export function sharesContiguousChunk(haystackNorm, needleNorm, minLen = 12) {
  if (!haystackNorm || !needleNorm) return false
  if (haystackNorm.includes(needleNorm)) return true
  if (needleNorm.length < minLen) return false
  for (let i = 0; i <= needleNorm.length - minLen; i++) {
    if (haystackNorm.includes(needleNorm.slice(i, i + minLen))) return true
  }
  return false
}

export function redactVerdictText(text, verdictsMap = {}) {
  if (typeof text !== "string" || !text) return { text, changed: false }
  const normEvByLetter = {}
  const fullEvList = []
  for (const [k, rec] of Object.entries(verdictsMap || {})) {
    const ne = normStr(rec && rec.ev)
    if (!ne) continue
    normEvByLetter[String(k).toUpperCase()] = ne
    if (ne.length >= 16) fullEvList.push(ne)
  }
  let changed = false
  const outLines = text.split(/\r?\n/).map((line) => {
    if (VERDICT_FILE_RE.test(line)) {
      changed = true
      return REDACTED_VERDICT_LINE
    }
    const nl = normStr(line)
    if (!nl) return line
    const vm = VERDICT_LINE.exec(line.trim())
    if (vm) {
      const L = vm[1].toUpperCase()
      const ne = normEvByLetter[L]
      if (ne && sharesContiguousChunk(nl, ne, 12)) {
        changed = true
        return REDACTED_VERDICT_LINE
      }
      return line
    }
    if (fullEvList.some((ne) => nl.includes(ne))) {
      changed = true
      return REDACTED_VERDICT_LINE
    }
    return line
  })
  return { text: changed ? outLines.join("\n") : text, changed }
}

export function extractAsk(region) {
  try {
    if (typeof region !== "string" || !region.trim()) return null
    const tailTxt = region.replace(TRAIL_TAG, "")
    const rawParts = tailTxt.split(SENT_SPLIT).map((s) => s.trim()).filter(Boolean)
    const parts = rawParts.filter((s) => !BARE_TAG.test(s.replace(/^[(（\s]+|[)）\s]+$/g, "")))
    if (!parts.length) return null
    const trySent = (sent, toEnd) => {
      if (sent.length < 3 || sent.length > 260) return null
      if (SUPERLATIVE.test(sent)) return null
      if (OPEN_ENDED_CUE.test(sent) && !CHOICE_CUE.test(sent)) return null
      const mm = ASK.exec(sent)
      if (!mm) return null
      const cs = Math.max(sent.lastIndexOf("，", mm.index), sent.lastIndexOf(",", mm.index)) + 1
      const clause = sent.slice(cs).trim()
      if (clause.length < 3) return null
      const idx = region.lastIndexOf(clause)
      if (idx < 0) return null
      if (toEnd) return region.slice(idx)
      const endPos = idx + clause.length
      const punc = region.slice(endPos).match(LEAD_TAG)
      return region.slice(idx, endPos + (punc ? punc[0].length : 0))
    }
    const lastSent = parts[parts.length - 1]
    const lastClean = lastSent.replace(/^[(（\s]+|[)）\s]+$/g, "")
    const isCardTail = CARD_TAIL.test(lastClean)
    if (OPEN_ENDED_CUE.test(lastSent) && !CHOICE_CUE.test(lastSent) && !isCardTail) return null
    const fromLast = trySent(lastSent, true)
    if (fromLast) {
      if (parts.length >= 2) {
        const prevSent = parts[parts.length - 2]
        const prevIdx = region.lastIndexOf(prevSent)
        const lastIdx = region.lastIndexOf(lastSent)
        const between = prevIdx >= 0 && lastIdx > prevIdx ? region.slice(prevIdx + prevSent.length, lastIdx) : ""
        if (CHOICE_CUE.test(prevSent) || QUESTION_CUE.test(prevSent) || /[？?]/.test(between)) {
          const fromPrevToEnd = trySent(prevSent, true)
          if (fromPrevToEnd) return fromPrevToEnd
        }
      }
      return fromLast
    }
    if (
      parts.length >= 2 &&
      !SUPERLATIVE.test(lastSent) &&
      (isCardTail || !QUESTION_CUE.test(lastSent)) &&
      !OPEN_ENDED_CUE.test(lastSent)
    ) {
      return trySent(parts[parts.length - 2], isCardTail)
    }
    return null
  } catch {
    return null
  }
}

export function parseOptions(body, naturalMode = false) {
  if (typeof body !== "string" || !body.trim()) return null
  const tryRegex = (re, inlineMode) => {
    const marks = [...body.matchAll(re)]
    if (!marks.length) return null
    const letters = marks.map((m) => m[2] || m[3] || m[4])
    const minLen = (inlineMode || naturalMode) ? 3 : 2
    if (inlineMode && marks[0].index > 40) return null
    const ok = letters.length >= minLen && letters.every((L, i) => L === String.fromCharCode(65 + i))
    if (!ok) return null
    const wrappedQuote = /^\s*["“]/.test(body) && /["”]\s*$/.test(body)
    const options = marks.map((m, i) => {
      const s = m.index + m[1].length
      const e = i + 1 < marks.length ? marks[i + 1].index : body.length
      let t = body.slice(s, e).trim()
      if (wrappedQuote && i === 0) t = t.replace(/^["“]+/, "")
      if (wrappedQuote && i === marks.length - 1) t = t.replace(/["”]+$/, "")
      return t.trim()
    })
    return { letters, options }
  }
  if (naturalMode) return tryRegex(NATURAL_OPTION_START, false)
  return tryRegex(OPTION_START, false) || tryRegex(INLINE_OPTION_START, true)
}

export function normalizeVerdictToken(tok) {
  if (!tok || typeof tok !== "string") return null
  const t = tok.trim().toLowerCase()
  if (t === "true" || t === "t" || t === "正确" || t === "对") return "true"
  if (t === "false" || t === "f" || t === "错误" || t === "不正确" || t === "错") return "false"
  return null
}

export function parseVerdicts(txt, minEvidence = 8) {
  const v = {}
  const failedLines = []
  if (typeof txt !== "string" || !txt) return { v, failedLines }
  const lines = txt.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || /^[-=]{3,}$/.test(line)) continue
    const m = VERDICT_LINE.exec(line)
    if (m) {
      const letter = m[1].toUpperCase()
      const norm = normalizeVerdictToken(m[2])
      const ev = (m[3] || "").trim().replace(/[`）)]+$/, "").trim()
      const reqLen = HAS_CJK.test(ev) ? Math.min(4, minEvidence) : minEvidence
      if (norm && ev.length >= reqLen) {
        v[letter] = { verdict: norm, ev }
      } else {
        failedLines.push({ line, letter, reason: !norm ? "bad_token" : "short_evidence" })
      }
      continue
    }
    const am = VERDICT_ATTEMPT.exec(line)
    if (am) {
      failedLines.push({ line, letter: am[1].toUpperCase(), reason: "format" })
    }
  }
  return { v, failedLines }
}

export function replaceInStem(text, from, to, anchor = MARK_START) {
  if (typeof text !== "string" || !from || from === to) return { text, changed: false }
  const markIdx = anchor ? text.indexOf(anchor) : -1
  const searchEnd = markIdx >= 0 ? markIdx : text.length
  if (from.length > searchEnd) return { text, changed: false }
  const idx = text.lastIndexOf(from, searchEnd - from.length)
  if (idx < 0 || idx + from.length > searchEnd) return { text, changed: false }
  return {
    text: text.slice(0, idx) + to + text.slice(idx + from.length),
    changed: true,
  }
}

export function replaceOnce(text, from, to) {
  if (typeof text !== "string" || !from || from === to) return { text, changed: false }
  const idx = text.indexOf(from)
  if (idx < 0) return { text, changed: false }
  return {
    text: text.slice(0, idx) + to + text.slice(idx + from.length),
    changed: true,
  }
}

export function injectTrailingText(messages, text) {
  if (!Array.isArray(messages) || !messages.length || !text) return false
  const firstUserIdx = messages.findIndex((m) => m && typeof m === "object" && m.role === "user")
  const lastIdx = messages.length - 1
  const last = messages[lastIdx]
  if (last && last.role === "tool" && Array.isArray(last.content)) {
    for (let i = last.content.length - 1; i >= 0; i--) {
      const it = last.content[i]
      if (!it || it.type !== "tool-result") continue
      const res = it.result
      if (res && typeof res === "object") {
        if ((res.type === "text" || res.type === "error-text") && typeof res.value === "string") {
          if (res.value.includes(text)) return false
          it.result = { ...res, value: res.value ? `${res.value}\n${text}` : text }
          return true
        }
        if (res.type === "content" && Array.isArray(res.value)) {
          if (res.value.some((p) => p && p.type === "text" && typeof p.text === "string" && p.text.includes(text))) return false
          it.result = { ...res, value: [...res.value, { type: "text", text: `\n${text}` }] }
          return true
        }
      } else if (typeof res === "string") {
        if (res.includes(text)) return false
        it.result = res ? `${res}\n${text}` : text
        return true
      }
    }
  }
  if (last && last.role === "user" && lastIdx !== firstUserIdx) {
    if (typeof last.content === "string") {
      if (last.content.includes(text)) return false
      last.content = last.content ? `${last.content}\n${text}` : text
      return true
    }
    if (Array.isArray(last.content)) {
      if (last.content.some((p) => p && p.type === "text" && typeof p.text === "string" && p.text.includes(text))) return false
      last.content = [...last.content, { type: "text", text: `\n${text}` }]
      return true
    }
  }
  messages.push({ role: "user", content: [{ type: "text", text }] })
  return true
}

function createSequentialEngine({
  dir,
  verdictPath,
  hiddenDir,
  hiddenVerdictPath,
  letters,
  options,
  ask,
  block,
  isSingleExplicit,
  hasOutputFormat = true,
  initialCalls = 0,
  revealAllAt,
  minEvidence,
  paceMinSpent,
  paceFactor,
  slowRevealEstReqS,
  slowTurnThresholdS,
  slowTurnMinCount,
  verifyReadyMinRemMs,
  fastVerifyMinRemMs,
  verifyReadyMaxCalls,
  maxRequests,
  limitMs,
  startMs,
  onRevealAll,
  log,
}) {
  const n = options.length
  let shown = 1
  let allShown = false
  let persistedReveal = false
  let persistedActiveState = true
  let failed = false
  let calls = Math.max(0, Math.floor(Number(initialCalls) || 0))
  let why = ""
  let sinceCall = calls
  let lastHintedRaw = ""
  const paced = {}
  let ctxAt = 0
  let measured = true
  let ewmaReqS = 0
  const recent3 = []
  const recent5 = []

  const getEstReqS = () => {
    if (!recent5.length) return 0
    const steady = medianOf(recent5)
    return Math.min(240, Math.max(steady, 0.7 * ewmaReqS))
  }
  const markLatency = () => {
    if (measured || !ctxAt) return
    measured = true
    const s = (Date.now() - ctxAt) / 1000
    if (!Number.isFinite(s) || s < 0) return
    const steadyBefore = medianOf(recent5)
    const sClamped = Math.min(s, Math.max(180, 3.0 * Math.max(30, steadyBefore)))
    ewmaReqS = recent5.length === 0 ? sClamped : 0.35 * sClamped + 0.65 * ewmaReqS
    recent3.push(s)
    if (recent3.length > 3) recent3.shift()
    recent5.push(s)
    if (recent5.length > 5) recent5.shift()
  }

  const elapsedMs = () => Math.max(0, Date.now() - startMs)
  const remainingMs = () => Math.max(0, limitMs - elapsedMs())
  const pressure = () => Math.max(calls / maxRequests, elapsedMs() / limitMs)
  const mem = { v: {}, raw: "", failedLines: [] }
  const readVerdicts = () => {
    let latestRaw = ""
    let latestFailed = []
    for (const p of [hiddenVerdictPath, verdictPath]) {
      let txt = ""
      try { txt = readFileSync(p, "utf8") } catch { continue }
      const parsedV = parseVerdicts(txt, minEvidence)
      for (const [k, val] of Object.entries(parsedV.v)) mem.v[k] = val
      latestRaw = txt
      latestFailed = parsedV.failedLines
    }
    mem.raw = latestRaw
    mem.failedLines = latestFailed
    return mem
  }

  const archiveVerdictsForBlindIsolation = () => {
    try {
      readVerdicts()
      if (existsSync(verdictPath)) {
        const raw = readFileSync(verdictPath, "utf8")
        mkdirSync(hiddenDir, { recursive: true })
        writeFileSync(hiddenVerdictPath, raw)
        rmSync(verdictPath, { force: true })
      }
    } catch (e) { log(`archiveVerdicts: ${e}`) }
  }

  const redactVerdictsFromResult = (event) => {
    try {
      if (!event || !event.result) return
      const { v } = readVerdicts()
      const c0 = event.result.content
      if (typeof c0 === "string") {
        const res = redactVerdictText(c0, v)
        if (res.changed) event.result = { ...event.result, content: res.text }
        return
      }
      if (Array.isArray(c0)) {
        let changed = false
        const out = c0.map((p) => {
          if (p && typeof p.text === "string") {
            const res = redactVerdictText(p.text, v)
            if (res.changed) { changed = true; return { ...p, text: res.text } }
          }
          return p
        })
        if (changed) event.result = { ...event.result, content: out }
      }
    } catch (e) { log(`redactVerdicts: ${e}`) }
  }

  const isSlowReveal = () => {
    const estReqS = getEstReqS()
    const recentSlowCount = recent3.filter((x) => x >= slowTurnThresholdS).length
    const optsLeft = Math.max(1, n - shown + 1)
    return calls >= 3 && recentSlowCount >= slowTurnMinCount && estReqS >= slowRevealEstReqS && remainingMs() < (optsLeft + 3.0) * estReqS * 1000
  }
  const shouldPressureReveal = () => pressure() >= revealAllAt || isSlowReveal()

  const advance = () => {
    if (failed || allShown) return null
    const { v } = readVerdicts()
    if (shown < n && v[letters[shown - 1]]) { shown += 1; sinceCall = calls; return "next" }
    if (shown >= n && v[letters[n - 1]]) {
      allShown = true; why = "all-verdicts"
      if (onRevealAll) onRevealAll()
      archiveVerdictsForBlindIsolation()
      log(`all verdicts at call ${calls}`)
      return "all"
    }
    if (shouldPressureReveal()) {
      const slow = isSlowReveal() && pressure() < revealAllAt
      shown = n; allShown = true; why = "pressure"
      if (onRevealAll) onRevealAll()
      archiveVerdictsForBlindIsolation()
      log(`reveal-all (${slow ? "slow-latency" : "pressure"}) at call ${calls} (estReqS=${getEstReqS().toFixed(1)}s, rem=${Math.round(remainingMs() / 1000)}s)`)
      return "pressure"
    }
    return null
  }

  const parseHint = () => {
    if (failed || allShown) return null
    const { v, raw, failedLines } = readVerdicts()
    if (!raw || raw === lastHintedRaw || !failedLines.length) return null
    const unresolved = failedLines.filter((f) => !v[f.letter])
    if (!unresolved.length) return null
    lastHintedRaw = raw
    const X = letters[shown - 1]
    const badLetters = [...new Set(unresolved.map((f) => f.letter))].join(", ")
    log(`verdict parse hint for ${badLetters} at call ${calls}`)
    return `[harness] Could not parse verdict line(s) for ${badLetters} in option_verdicts.md. Use \`${X}: true | <decisive evidence>\` or \`${X}: false | <decisive evidence>\` with >=8 ASCII (or >=4 CJK) characters of concrete evidence, then save to reveal the next option.`
  }

  const paceNote = () => {
    if (failed || allShown) return null
    const X = letters[shown - 1]
    if (paced[X]) return null
    const spent = calls - sinceCall
    if (spent < paceMinSpent) return null
    const elapsed = elapsedMs()
    const perCall = calls > 0 ? elapsed / calls : 0
    const byCalls = revealAllAt * maxRequests - calls
    const byTime = perCall > 0 ? (revealAllAt * limitMs - elapsed) / perCall : Infinity
    const left = Math.max(0, Math.floor(Math.min(byCalls, byTime)))
    const optsLeft = n - shown + 1
    if (left >= paceFactor * optsLeft) return null
    paced[X] = true
    log(`pace note ${X} at call ${calls}: spent ${spent}, left ${left}, options left ${optsLeft}`)
    const each = Math.max(1, Math.floor(left / optsLeft))
    const rest = optsLeft > 1 ? `${optsLeft} options still need a verdict line (${X} and ${optsLeft - 1} more), about ${each} call${each === 1 ? "" : "s"} each` : `${X} still needs its verdict line`
    const after = shown < n ? "the one-at-a-time review ends and the options not yet shown are revealed all at once" : "the one-at-a-time review ends"
    const leftTxt = left <= 1 ? "At most 1 model call remains" : `About ${left} model calls remain`
    return `[harness] Pace check: option ${X} has taken ${spent} model calls. ${leftTxt} before ${after}; ${rest}. Settle ${X} now from the evidence you already have: run at most one more quick check, and only if it would decide ${X}; do not start new searches, downloads or pixel-level measurements for it. Then APPEND its verdict line to option_verdicts.md (\`${X}: true | <decisive evidence>\` or \`${X}: false | <decisive evidence>\`) and give each remaining option a short, focused check.`
  }

  const CONTINUE = "Keep working with tool calls: a text reply ends the session, so do not reply with text until every option has a verdict line."
  const nextNotice = () => {
    const X = letters[shown - 1]
    return `[harness] Verdict for ${letters[shown - 2]} saved. Next option (${X}, ${shown} of ${n}):\n${options[shown - 1]}\nJudge it by itself against the figures, source paper, and established knowledge with the 5-dimension checklist: (a) exact entity/panel/group/condition/time point, (b) value & direction (↑/↓/ns), (c) whether scope words (only/all/always/proves) or causal claims are actually tested by the experiment. Mark true if every claim holds; false if any claim contradicts the data, misstates a value/direction/group/condition/time point/panel, or overstates scope/causality. Then APPEND one line to option_verdicts.md (do not overwrite earlier lines): \`${X}: true | <decisive evidence>\` or \`${X}: false | <decisive evidence>\`. ${CONTINUE}`
  }
  const optionLines = (k) => options.slice(0, k).join("\n")

  const initialRender = `${MARK_START}\nThis multiple-choice question has ${n} options (A–${letters[n - 1]}). The harness shows them one at a time, so that each option is judged on its own merits, with the same scrutiny as every other option.\n\nOptions shown so far (1 of ${n}):\n${optionLines(1)}\n\nHow to proceed:\n1. The question's selection instruction (whether the true or the false statements are to be selected) is withheld until every option has a verdict, so judge each statement only on whether it holds. Do not guess the instruction.\n2. Judge the newest option (${letters[0]}) by itself against the figures, source paper, and established knowledge — not relative to other options. Run a concise 5-dimension falsification check before recording \`${letters[0]}: true|false | <evidence>\`: (a) exact entity/panel/group/condition/time point, (b) value & direction (↑/↓/ns) and statistical significance, (c) whether scope words (only/all/always/proves/necessary/sufficient) or causal claims (causes/because/required for) are actually tested by the experiment. Mark \`true\` if every claim holds (including accurate summaries or reasonable hedged inferences consistent with the data); mark \`false\` if any claim contradicts the data, misstates a value/direction/group/condition/time point/panel, or overstates scope or causality beyond what was tested.\n3. APPEND one line to option_verdicts.md (never overwrite earlier lines): \`${letters[0]}: true | <decisive evidence>\` or \`${letters[0]}: false | <decisive evidence>\`. The harness then shows the next option in that tool result.\n4. ${CONTINUE} Give the final answer only after all ${n} options have a verdict line.\n\n`

  const fmtReminder = hasOutputFormat ? FORMAT_REMINDER : FORMAT_REMINDER_NATURAL

  const renderPostCompactionState = () => {
    const { v } = readVerdicts()
    const shownLetters = letters.slice(0, shown)
    const vs = shownLetters.map((L) => (v[L] ? `${L}: ${v[L].verdict} | ${v[L].ev.slice(0, 180)}` : `${L}: (pending)`)).join("\n")
    const curL = letters[shown - 1]
    return `[harness] Sequential review state restored after context compaction (${shown} of ${n} options shown so far; selection instruction remains withheld until all ${n} options have verdicts):\n${optionLines(shown)}\n\nRecorded verdicts so far (option_verdicts.md):\n${vs}\n\nContinue judging option ${curL} (${shown} of ${n}) on its own merits and APPEND \`${curL}: true|false | <decisive evidence>\` to option_verdicts.md. ${CONTINUE}`
  }

  const renderReveal = () => {
    const { v } = readVerdicts()
    const vs = letters.map((L) => (v[L] ? `${L}: ${v[L].verdict} | ${v[L].ev.slice(0, 220)}` : `${L}: (no verdict)`)).join("\n")
    const montagePart = hasWorkspaceFiguresInDir(dir)
      ? `first build a single high-DPI labeled panel \`--montage\` PNG (via \`bio_tools.py zoom --boxes ... --montage\`) covering every option-referenced panel, and pass <=2 images (overview figure PNG + that exact \`--montage\` PNG path)`
      : `pass <=2 images (overview figure PNG + 1 high-DPI labeled panel \`--montage\` PNG if crops exist; NEVER 5+ loose crop files)`
    if (why === "pressure") {
      const canFastVerify = remainingMs() >= fastVerifyMinRemMs && calls <= verifyReadyMaxCalls
      const fastVerifyHandoff = canFastVerify
        ? `\n\n${VERIFY_READY_TAG} Fast-verifier handoff: finish judging ONLY the remaining unjudged options concisely from your evidence, then STILL spawn the blind \`verifier\` subagent for a focused 2-turn audit. Before spawning, ${montagePart}, plus (a) the exact unblinded question and all ${n} options, and (b) local workspace paper/text paths alongside DOI/PMCID so verifier reads local files directly instead of web-searching — NEVER share option_verdicts.md or draft verdicts. Ask verifier for a compact per-option ledger (\`Option X | true/false | Panel/Axis/Group | Exact Pixel/Value Reading | Falsification Check\`). On any disagreement, forbid >=4-turn wandering spirals: run at most 2 surgical falsification checks (\`zoom --grid\`/\`measure\`/\`blot\` on the disputed panel + exact local caption/results grep) and weight the blind verifier's fresh visual reading equally to your prior verdict.`
        : ""
      return `[harness] All options:\n${optionLines(n)}\n\n(All ${n} options are now shown early because the session budget/time is running low.)\nYour recorded verdicts so far (option_verdicts.md):\n${vs}\n\nThe question's selection instruction is now shown: "${ask}"\n\nJudge ONLY the remaining options without a verdict concisely on their own merits, make sure your final selection matches the selection instruction "${ask}" and your verdicts, then write the final answer in the requested format.\n${fmtReminder}${fastVerifyHandoff}`
    }
    const canVerify = remainingMs() >= verifyReadyMinRemMs && calls <= verifyReadyMaxCalls
    const verifyHandoff = canVerify
      ? `\n\n${VERIFY_READY_TAG} MANDATORY blind audit before answering: spawn the blind \`verifier\` subagent once. Before spawning, ${montagePart}, plus (a) the exact unblinded question and all ${n} options, and (b) local workspace paper/text paths alongside resolved source-paper DOI/PMCID so verifier reads local files directly instead of drifting into web search — NEVER share option_verdicts.md or draft verdicts. Instruct verifier to return a compact per-option ledger: \`Option X | true/false | Panel/Axis/Group | Exact Pixel/Value Reading | Falsification Check\`. Falsification-first tie-breaker: on any primary-vs-verifier disagreement, NEVER enter >=4-turn wandering spirals — run at most 2 surgical falsification checks (\`zoom --grid\`/\`measure\`/\`blot\` on the disputed panel + exact local caption/results grep) and weight the blind verifier's fresh visual reading equally to your prior verdict before committing.`
      : ""
    const selfCheck = isSingleExplicit
      ? `Self-check before answering: re-read what the question asks you to select and make sure your final answer follows from your own verdicts and that criterion. Because the stem explicitly asks for one option, if your verdicts yield zero or multiple matching options, re-examine the options side by side to identify any overly strict or overly lenient verdict and update its line with evidence before answering. Otherwise, do not drop or add letters contrary to your verdicts.`
      : `Self-check before answering: re-read what the question asks you to select (polarity and scope) and make sure your final answer follows mechanically from your own verdicts and that criterion. A choice question may have one or multiple matching options—include every option whose verdict matches the selection criterion, and never drop a valid option to force a single letter. If your verdicts yield zero matching options, re-examine the options side by side to identify any overly strict or overly lenient verdict and update its line with evidence before answering. Otherwise, do not drop or add letters contrary to your verdicts.`
    return `[harness] All options:\n${optionLines(n)}\n\nAll ${n} options are shown. Your own recorded verdicts (option_verdicts.md):\n${vs}\n\nThe question's selection instruction is now shown: "${ask}"\n\n${selfCheck} Then write the final answer in the requested format.\n${fmtReminder}${verifyHandoff}`
  }

  return {
    n,
    letters,
    options,
    ask,
    block,
    initialRender,
    get calls() { return calls },
    get allShown() { return allShown },
    get persistedReveal() { return persistedReveal },
    set persistedReveal(v) { persistedReveal = v },
    get persistedActiveState() { return persistedActiveState },
    set persistedActiveState(v) { persistedActiveState = v },
    get failed() { return failed },
    set failed(v) { failed = v },
    incCalls() { calls += 1; ctxAt = Date.now(); measured = false; return calls },
    addExternalCall() { calls += 1; return calls },
    markLatency,
    getEstReqS,
    remainingMs,
    pressure,
    isSlowReveal,
    shouldPressureReveal,
    forcePressureReveal(reasonOverride = null) {
      const slow = !reasonOverride && isSlowReveal() && pressure() < revealAllAt
      shown = n; allShown = true; why = "pressure"; persistedActiveState = true
      if (onRevealAll) onRevealAll()
      archiveVerdictsForBlindIsolation()
      log(`reveal-all (${reasonOverride || (slow ? "slow-latency" : "pressure")}, context fallback) at call ${calls} (estReqS=${getEstReqS().toFixed(1)}s, rem=${Math.round(remainingMs() / 1000)}s)`)
    },
    advance,
    parseHint,
    paceNote,
    nextNotice,
    renderPostCompactionState,
    renderReveal,
    archiveVerdictsForBlindIsolation,
    redactVerdictsFromResult,
  }
}

function swapSingleMessage(m, from, to, stemOnly = false, anchor = MARK_START) {
  let k = 0
  if (!m || m.role !== "user") return 0
  if (typeof m.content === "string") {
    const res = stemOnly ? replaceInStem(m.content, from, to, anchor) : replaceOnce(m.content, from, to)
    if (res.changed) { m.content = res.text; k++ }
  } else if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (p && p.type === "text" && typeof p.text === "string") {
        const res = stemOnly ? replaceInStem(p.text, from, to, anchor) : replaceOnce(p.text, from, to)
        if (res.changed) { p.text = res.text; k++ }
      }
    }
  }
  return k
}

function swapUserMessageAt(messages, idx, from, to, stemOnly = false, anchor = MARK_START) {
  if (Array.isArray(messages) && idx >= 0 && idx < messages.length) {
    const k = swapSingleMessage(messages[idx], from, to, stemOnly, anchor)
    if (k > 0) return k
  }
  return swapUserMessages(messages, from, to, stemOnly, anchor, false)
}

function swapUserMessages(messages, from, to, stemOnly = false, anchor = MARK_START, firstOnly = false) {
  let k = 0
  for (const m of messages) {
    if (!m || m.role !== "user") continue
    k += swapSingleMessage(m, from, to, stemOnly, anchor)
    if (firstOnly) break
  }
  return k
}

export default {
  id: "seq-options",
  async setup(ctx) {
    const log = (s) => { try { process.stderr.write(`seq-options: ${s}\n`) } catch {} }
    const selfDir = (() => { try { return dirname(fileURLToPath(import.meta.url)) } catch { return null } })()
    const removeSelf = () => {
      try {
        if (selfDir && selfDir.includes(".oc-plugins")) rmSync(selfDir, { recursive: true, force: true })
      } catch (e) { log(`self-remove: ${e}`) }
    }
    let promptPath = null
    let full = null
    let fileMasked = false
    const restoreFile = () => {
      if (!fileMasked || !promptPath || full === null) return
      try {
        writeFileSync(promptPath, full)
        fileMasked = false
      } catch (e) { log(`restore failed: ${e}`) }
    }
    try {
      const opt = (ctx && ctx.options) || {}
      const multiSelectNote = opt.multiSelectNote === true || opt.multiSelectNote === "1" || opt.multiSelectNote === 1
      const undeclaredCountNote =
        process.env.BIOAGENT_UNDECLARED_COUNT === "1" ? true
        : process.env.BIOAGENT_UNDECLARED_COUNT === "0" ? false
        : (opt.undeclaredCountNote === true || opt.undeclaredCountNote === "1" || opt.undeclaredCountNote === 1)
      const convSeq =
        process.env.BIOAGENT_CONV_SEQ_OPTIONS === "1" ? true
        : process.env.BIOAGENT_CONV_SEQ_OPTIONS === "0" ? false
        : (opt.conversationSeqOptions === true || opt.conversationSeqOptions === "1" || opt.conversationSeqOptions === 1)
      const seqMode = process.env.BIOAGENT_SEQ_OPTIONS === "1"
      if (!seqMode && !multiSelectNote && !convSeq) { removeSelf(); return }

      const env = process.env
      const pos = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d }
      const revealAllAt = pos(opt.revealAllAt, DEFAULT_REVEAL_ALL_AT)
      const minEvidence = pos(opt.minEvidence, 8)
      const paceMinSpent = pos(opt.paceMinSpent, DEFAULT_PACE_MIN_SPENT)
      const paceFactor = pos(opt.paceFactor, DEFAULT_PACE_FACTOR)
      const slowRevealEstReqS = pos(opt.slowRevealEstReqS, DEFAULT_SLOW_REVEAL_EST_REQ_S)
      const slowTurnThresholdS = pos(opt.slowTurnThresholdS, DEFAULT_SLOW_TURN_THRESHOLD_S)
      const slowTurnMinCount = Math.floor(pos(opt.slowTurnMinCount, DEFAULT_SLOW_TURN_MIN_COUNT))
      const verifyReadyMinRemMs = pos(opt.verifyReadyMinRemS, 540) * 1000
      const fastVerifyMinRemMs = pos(opt.fastVerifyMinRemS, 420) * 1000
      const verifyReadyMaxCalls = Math.floor(pos(opt.verifyReadyMaxCalls, DEFAULT_VERIFY_READY_MAX_CALLS))
      const maxRequests = Math.floor(pos(opt.maxRequests ?? env.BIOAGENT_MAX_REQUESTS, 64))
      const limitMs = pos(opt.timeLimitSeconds ?? env.BIOAGENT_TIME_LIMIT_S, 3600) * 1000
      const deadlineMs = pos(opt.deadlineUnix ?? env.BIOAGENT_DEADLINE_UNIX, 0) * 1000 || Date.now() + limitMs
      const startMs = deadlineMs - limitMs
      const dir = (ctx && typeof ctx.directory === "string" && ctx.directory) || process.cwd()
      const nonNeg = (v, d) => { const n = Number(v); return v !== undefined && v !== null && v !== "" && Number.isFinite(n) && n >= 0 ? n : d }
      const inactiveRemindAtCall = Math.floor(nonNeg(opt.inactiveRemindAtCall, DEFAULT_INACTIVE_REMIND_AT_CALL))

      promptPath = join(dir, "solver-prompt.txt")
      const verdictPath = join(dir, "option_verdicts.md")
      const hiddenDir = join(dir, ".tmp")
      const hiddenVerdictPath = join(hiddenDir, ".seq-options-verdicts.md")

      // ---------------------------------------------------------------------
      // Mode 1: Conversation mode (no BIOAGENT_SEQ_OPTIONS=1 / no solver-prompt.txt)
      // When `conversationSeqOptions` is enabled (and not an eval-mode fallback),
      // proposition MCQs automatically run the full 5-step sequential blind review
      // per sessionID without touching `BIOAGENT_SEQ_OPTIONS` (budget-guard stays
      // untouched) or stored user text.
      // ---------------------------------------------------------------------
      const registerConversationHooks = async (reason, allowConvSeq = convSeq) => {
        const convActive = Boolean(allowConvSeq)
        if (inactiveRemindAtCall <= 0 && !multiSelectNote && !convActive) {
          log(`${reason}; inactive mode registers nothing (remindAt=0, multiSelectNote off)`)
          return
        }
        log(`${reason}; conversation mode armed (convSeq=${convActive}, multiSelectNote=${multiSelectNote}, undeclaredCountNote=${undeclaredCountNote}, remindAt=${inactiveRemindAtCall})`)

        const sessions = new Map()
        const childSids = new Set()
        const parentOfChild = new Map()
        const multiSelectLoggedSids = new Set()
        // Align with non-sequential budget-guard: +1 margin for OpenCode's session.title call
        // (subagent denied at call 51 -> cap at 49) and subagentMinRemS=600s.
        const convVerifyMaxCalls = Math.min(verifyReadyMaxCalls, 49)
        const convVerifyMinRemMs = Math.max(verifyReadyMinRemMs, 600_000)

        const sidOf = (ev) => (ev && typeof ev.sessionID === "string" && ev.sessionID) ? ev.sessionID : "__default__"
        const parentSidOf = (ev) => (ev && typeof (ev.parentID || ev.parentSessionID || ev.parent_session_id) === "string")
          ? (ev.parentID || ev.parentSessionID || ev.parent_session_id)
          : null
        const isVerifierEv = (ev) => Boolean(ev && ev.agent && String(ev.agent).toLowerCase() === "verifier")
        const isPrimaryAgentEv = (ev) => Boolean(ev && ev.agent && /^(?:bioresearch|bioeval)$/i.test(String(ev.agent)))
        const safeReadVerdictRaw = () => { try { return readFileSync(verdictPath, "utf8") } catch { return "" } }
        const hasExplicitDeadline = pos(opt.deadlineUnix ?? env.BIOAGENT_DEADLINE_UNIX, 0) > 0
        const makeSessionRec = (sid) => ({
          active: false,
          retired: false,
          sid,
          mcqMsgIdx: -1,
          mcqMsgKey: null,
          mcqMaskedKey: null,
          mcqUserCount: 0,
          lastScannedMsgKey: null,
          sessionCalls: 0,
          sessionStartMs: hasExplicitDeadline ? startMs : Date.now(),
          engine: null,
          mcq: null,
          subagentInFlight: 0,
          subagentStartedAt: 0,
          verdictRawBefore: "",
        })
        const activeMcqCount = () => {
          let k = 0
          for (const r of sessions.values()) {
            if (r.active && !r.retired && r.engine && !r.engine.allShown) k += 1
          }
          return k
        }
        const anySubagentActive = () => [...sessions.values()].some((r) => r.subagentInFlight > 0)

        const findInFlightParent = () => {
          let best = null
          for (const rec of sessions.values()) {
            if (rec.subagentInFlight > 0) {
              if (!best || (rec.subagentStartedAt || 0) >= (best.subagentStartedAt || 0)) best = rec
            }
          }
          return best
        }

        const isNonPrimaryConv = (ev, allowInFlightBind = false) => {
          if (!ev || typeof ev !== "object") return false
          const sid = sidOf(ev)
          const pSid = parentSidOf(ev)
          if (isVerifierEv(ev)) {
            if (sid !== "__default__") childSids.add(sid)
            if (pSid && pSid !== sid && sid !== "__default__") parentOfChild.set(sid, pSid)
            else if (sid !== "__default__" && !parentOfChild.has(sid)) {
              const p = findInFlightParent()
              if (p) parentOfChild.set(sid, p.sid)
            }
            return true
          }
          if (pSid && pSid !== sid) {
            if (sid !== "__default__") {
              childSids.add(sid)
              parentOfChild.set(sid, pSid)
            }
            return true
          }
          if (childSids.has(sid)) return true
          if (isSubagentSystemPrompt(ev)) {
            if (sid !== "__default__") {
              childSids.add(sid)
              if (!parentOfChild.has(sid)) {
                const p = findInFlightParent()
                if (p) parentOfChild.set(sid, p.sid)
              }
            }
            return true
          }
          if (allowInFlightBind && !sessions.has(sid) && !isPrimaryAgentEv(ev)) {
            const p = findInFlightParent()
            if (p) {
              if (sid !== "__default__") {
                childSids.add(sid)
                parentOfChild.set(sid, p.sid)
              }
              return true
            }
          }
          return false
        }

        const getIsolatedEngineForChild = (ev) => {
          const sid = sidOf(ev)
          let pSid = parentSidOf(ev) || parentOfChild.get(sid) || null
          if (!pSid) {
            const p = findInFlightParent()
            if (p) {
              pSid = p.sid
              if (sid !== "__default__") parentOfChild.set(sid, pSid)
            }
          }
          if (pSid) {
            const prec = sessions.get(pSid)
            if (prec && prec.engine) {
              if (prec.active && !prec.retired) return prec.engine
              // If parent already retired but archived verdicts still exist on disk, keep isolating its own child.
              if (existsSync(verdictPath) || existsSync(hiddenVerdictPath)) return prec.engine
            }
            return null
          }
          if (!existsSync(verdictPath) && !existsSync(hiddenVerdictPath)) return null
          let fallbackEng = null
          for (const rec of sessions.values()) {
            if (rec.engine && (rec.active || !rec.retired)) fallbackEng = rec.engine
          }
          return fallbackEng
        }

        let firstPrimarySid = null
        let inactiveCalls = 0
        let seenSubagent = false
        let reminderSent = false

        try {
          await ctx.session.hook("compaction", (ev) => {
            if (!ev || isNonPrimaryConv(ev, false)) return
            const rec = sessions.get(sidOf(ev))
            if (!rec) return
            rec.sessionCalls += 1
            if (!rec.active || !rec.engine || rec.retired) return
            const eng = rec.engine
            eng.addExternalCall()
            if (!eng.allShown) {
              // Mask unrevealed options and unblinded ask before compaction summarizer reads history.
              if (Array.isArray(ev.messages)) {
                try {
                  swapUserMessageAt(ev.messages, rec.mcqMsgIdx, eng.block, eng.initialRender, false, MARK_START)
                  swapUserMessageAt(ev.messages, rec.mcqMsgIdx, eng.ask, BLIND, true, eng.initialRender)
                } catch {}
              }
              eng.persistedActiveState = false
            } else {
              eng.persistedReveal = false
            }
          })
        } catch (e) { log(`register conv compaction: ${e}`) }

        try {
          await ctx.permission.hook("evaluate", (ev) => {
            if (!ev) return
            if (ev.action === "subagent") seenSubagent = true
            if (isNonPrimaryConv(ev, true)) {
              seenSubagent = true
              const isoEng = getIsolatedEngineForChild(ev)
              if (isoEng && referencesVerdictsFile(ev)) {
                ev.effect = "deny"
                ev.message = VERDICT_DENY_MSG
                log(`denied non-primary permission (${ev.sessionID || ev.agent || "?"}) for option_verdicts`)
              }
              return
            }
            const rec = sessions.get(sidOf(ev))
            if (rec && rec.active && !rec.retired && rec.engine) rec.engine.markLatency()
          })
        } catch {}

        try {
          await ctx.tool.hook("execute.before", (ev) => {
            if (!ev) return
            const isSubTool = String(ev.tool || "").toLowerCase() === "subagent"
            if (isSubTool) seenSubagent = true
            if (isNonPrimaryConv(ev, true)) {
              seenSubagent = true
              const isoEng = getIsolatedEngineForChild(ev)
              if (isoEng && referencesVerdictsFile(ev)) {
                log(`blocked non-primary tool (${ev.tool || "?"} / ${ev.sessionID || ev.agent || "?"}) for option_verdicts`)
                throw new Error(VERDICT_DENY_MSG)
              }
              return
            }
            const sid = sidOf(ev)
            let rec = sessions.get(sid)
            if (!rec) {
              rec = makeSessionRec(sid)
              sessions.set(sid, rec)
            }
            if (isSubTool) {
              rec.subagentInFlight += 1
              rec.subagentStartedAt = Date.now()
            }
            if (rec.active && !rec.retired && rec.engine) {
              rec.verdictRawBefore = safeReadVerdictRaw()
              try { rec.engine.markLatency() } catch {}
            }
          })
        } catch {}

        try {
          await ctx.session.hook("context", (ev) => {
            if (!ev || !Array.isArray(ev.messages)) return
            if (isNonPrimaryConv(ev, false)) {
              seenSubagent = true
              const cSid = sidOf(ev)
              const pSid = parentSidOf(ev) || parentOfChild.get(cSid) || findInFlightParent()?.sid || null
              const prec = pSid ? sessions.get(pSid) : null
              if (prec) {
                prec.sessionCalls += 1
                if (prec.active && !prec.retired && prec.engine) prec.engine.addExternalCall()
              }
              return
            }

            const sid = sidOf(ev)
            let rec = sessions.get(sid)
            if (!rec) {
              rec = makeSessionRec(sid)
              sessions.set(sid, rec)
            }
            // Primary session back in context => any prior synchronous subagent call has completed or aborted.
            if (rec.subagentInFlight > 0) rec.subagentInFlight = 0

            // Check budget-guard FINALIZE/HARD LOCK BEFORE swapUserMessageAt can strip appended text from user msg.
            const toolsStripped = Boolean(
              ev.tools && typeof ev.tools === "object" &&
              (Array.isArray(ev.tools) ? ev.tools.length === 0 : Object.keys(ev.tools).length === 0)
            )
            const budgetSyncNeeded = toolsStripped || hasBudgetFinalizeOrLock(ev.messages)

            const lastReal = findLastRealUserMessage(ev.messages)
            const isSameMcqTurn = (key) => Boolean(key && (key === rec.mcqMsgKey || key === rec.mcqMaskedKey))

            // Retire a completed MCQ as soon as a genuinely DIFFERENT real user message arrives
            // (immune to synthetic [budget]/[harness] user pushes AND <conversation-checkpoint> resets).
            if (rec.active && rec.engine && rec.engine.allShown && lastReal.key && !isSameMcqTurn(lastReal.key)) {
              rec.active = false
              rec.retired = true
              if (activeMcqCount() === 0 && !anySubagentActive()) {
                try {
                  if (existsSync(verdictPath)) rmSync(verdictPath, { force: true })
                  if (existsSync(hiddenVerdictPath)) rmSync(hiddenVerdictPath, { force: true })
                } catch {}
              }
            }

            // Scan any new real user turn (Turn 1, Turn 2 after non-MCQ, or post-compaction MCQ) for an MCQ.
            if (!rec.active && convActive && lastReal.key && lastReal.key !== rec.lastScannedMsgKey) {
              rec.lastScannedMsgKey = lastReal.key
              const mcq = extractConversationMCQ(lastReal.text)
              if (mcq) {
                const otherUnrevealed = [...sessions.values()].some(
                  (other) => other.sid !== sid && other.active && !other.retired && other.engine && !other.engine.allShown
                )
                if (!otherUnrevealed) {
                  try {
                    if (existsSync(verdictPath)) rmSync(verdictPath, { force: true })
                    if (existsSync(hiddenVerdictPath)) rmSync(hiddenVerdictPath, { force: true })
                  } catch {}
                }
                const engine = createSequentialEngine({
                  dir,
                  verdictPath,
                  hiddenDir,
                  hiddenVerdictPath,
                  letters: mcq.letters,
                  options: mcq.options,
                  ask: mcq.ask,
                  block: mcq.block,
                  isSingleExplicit: mcq.isSingleExplicit,
                  hasOutputFormat: /\[Output\s+format\]/i.test(lastReal.text),
                  // Account for prior calls in this session + 1 call margin for OpenCode's session.title.
                  initialCalls: rec.sessionCalls > 0 ? rec.sessionCalls + 1 : 0,
                  revealAllAt,
                  minEvidence,
                  paceMinSpent,
                  paceFactor,
                  slowRevealEstReqS,
                  slowTurnThresholdS,
                  slowTurnMinCount,
                  verifyReadyMinRemMs: convVerifyMinRemMs,
                  fastVerifyMinRemMs,
                  verifyReadyMaxCalls: convVerifyMaxCalls,
                  maxRequests,
                  limitMs,
                  startMs: rec.sessionStartMs,
                  onRevealAll: null,
                  log,
                })
                rec.active = true
                rec.retired = false
                rec._loggedActive = false
                rec.mcq = mcq
                rec.engine = engine
                rec.mcqMsgIdx = lastReal.idx
                rec.mcqMsgKey = lastReal.key
                rec.mcqMaskedKey = null
                rec.mcqUserCount = lastReal.userCount
              }
            }

            rec.sessionCalls += 1

            if (rec.active && !rec.retired && rec.engine) {
              const eng = rec.engine
              try {
                const c = eng.incCalls()
                if (eng.failed) {
                  swapUserMessageAt(ev.messages, rec.mcqMsgIdx, eng.initialRender, eng.block, false, MARK_START)
                  swapUserMessageAt(ev.messages, rec.mcqMsgIdx, BLIND, eng.ask, true, eng.block)
                  return
                }
                const edits = swapUserMessageAt(ev.messages, rec.mcqMsgIdx, eng.block, eng.initialRender, false, MARK_START)
                swapUserMessageAt(ev.messages, rec.mcqMsgIdx, eng.ask, BLIND, true, eng.initialRender)
                if (!rec.mcqMaskedKey && rec.mcqMsgIdx >= 0 && rec.mcqMsgIdx < ev.messages.length && isRealUserMessage(ev.messages[rec.mcqMsgIdx])) {
                  const mm = ev.messages[rec.mcqMsgIdx]
                  rec.mcqMaskedKey = (typeof mm.id === "string" && mm.id)
                    ? `id:${mm.id}`
                    : `txt:${msgTextOf(mm).replace(TRAILING_SYNTHETIC_LINES_RE, "")}`
                }
                if (edits > 0 && (c === 1 || rec.sessionCalls === 1 || eng.calls === rec.sessionCalls + 1)) {
                  if (!rec._loggedActive) {
                    rec._loggedActive = true
                    log(`conversation-seq active: ${eng.n} options (${rec.mcq.layout}); sid=${sid}; turn=${rec.mcqUserCount}; revealAllAt=${revealAllAt}; paceMin=${paceMinSpent}; paceFactor=${paceFactor}; verifyMax=${convVerifyMaxCalls}; edits=${edits}`)
                  }
                }
                if (!eng.allShown && (eng.shouldPressureReveal() || budgetSyncNeeded)) {
                  eng.forcePressureReveal(budgetSyncNeeded ? "budget-sync" : null)
                }
                if (!eng.allShown && !eng.persistedActiveState) {
                  injectTrailingText(ev.messages, eng.renderPostCompactionState())
                } else if (eng.allShown && !eng.persistedReveal) {
                  injectTrailingText(ev.messages, eng.renderReveal())
                }
              } catch (e) {
                log(`conv context: ${(e && e.stack) || e}`)
                eng.failed = true
                try {
                  swapUserMessageAt(ev.messages, rec.mcqMsgIdx, eng.initialRender, eng.block, false, MARK_START)
                  swapUserMessageAt(ev.messages, rec.mcqMsgIdx, BLIND, eng.ask, true, eng.block)
                } catch {}
              }
              return
            }

            // Non-active session or follow-up turn after retired MCQ: check ONLY the current real user turn.
            if (multiSelectNote && lastReal.text) {
              const userText = lastReal.text
              const note = wantsEveryLetter(userText)
                ? MULTI_SELECT_NOTE
                : (undeclaredCountNote && countUndeclared(userText))
                  ? UNDECLARED_COUNT_NOTE
                  : null
              if (note && injectTrailingText(ev.messages, note)) {
                const logKey = `${sid}:${lastReal.key}`
                if (!multiSelectLoggedSids.has(logKey)) {
                  multiSelectLoggedSids.add(logKey)
                  log(note === MULTI_SELECT_NOTE ? `multi-select note injected` : `undeclared-count note injected`)
                }
              }
            }
            if (!firstPrimarySid && typeof ev.sessionID === "string" && ev.sessionID) firstPrimarySid = ev.sessionID
            if (firstPrimarySid && ev.sessionID && ev.sessionID !== firstPrimarySid) { seenSubagent = true; return }
            inactiveCalls += 1
            if (inactiveRemindAtCall > 0 && !seenSubagent && !reminderSent && inactiveCalls >= inactiveRemindAtCall) {
              reminderSent = true
              injectTrailingText(ev.messages, formatInactiveVerifierReminder(hasWorkspaceFiguresInDir(dir)))
              log(`inactive early-verifier reminder at call ${inactiveCalls}`)
            }
          })
        } catch (e) { log(`register conv context: ${e}`) }

        try {
          await ctx.tool.hook("execute.after", (ev) => {
            try {
              if (!ev) return
              const isSubTool = String(ev.tool || "").toLowerCase() === "subagent"
              if (isNonPrimaryConv(ev, true)) {
                seenSubagent = true
                const isoEng = getIsolatedEngineForChild(ev)
                if (isoEng && ev.result) isoEng.redactVerdictsFromResult(ev)
                return
              }
              const rec = sessions.get(sidOf(ev))
              if (isSubTool) {
                seenSubagent = true
                if (rec) rec.subagentInFlight = Math.max(0, rec.subagentInFlight - 1)
              }
              if (!rec || !rec.active || rec.retired || !rec.engine || !ev.result || rec.engine.failed) return
              const eng = rec.engine
              if (!isSubTool) eng.markLatency()
              // If >1 concurrent active MCQ sessions share one workspace, only advance when THIS session
              // actually touched or modified option_verdicts.md.
              const canAdvance = activeMcqCount() <= 1 || referencesVerdictsFile(ev) || safeReadVerdictRaw() !== rec.verdictRawBefore
              let text = null
              if (!eng.allShown) {
                const st = canAdvance ? eng.advance() : null
                if (st === "next") { eng.persistedActiveState = true; text = eng.nextNotice() }
                else if (st === "all" || st === "pressure") { eng.archiveVerdictsForBlindIsolation(); eng.persistedActiveState = true; eng.persistedReveal = true; text = eng.renderReveal() }
                else if (!eng.persistedActiveState) {
                  eng.persistedActiveState = true
                  text = eng.renderPostCompactionState()
                } else {
                  const parts = []
                  const ph = canAdvance ? eng.parseHint() : null
                  if (ph) parts.push(ph)
                  const pn = eng.paceNote()
                  if (pn) parts.push(pn)
                  if (parts.length) text = parts.join("\n")
                }
              } else if (!eng.persistedReveal) {
                eng.persistedReveal = true
                text = eng.renderReveal()
              }
              if (!text) return
              const c0 = ev.result.content
              if (typeof c0 === "string") {
                ev.result = { ...ev.result, content: c0 ? `${c0}\n${text}` : text }
              } else {
                const content = Array.isArray(c0) ? c0 : []
                ev.result = { ...ev.result, content: [...content, { type: "text", text: `\n${text}` }] }
              }
            } catch (e) { log(`conv execute.after: ${(e && e.stack) || e}`) }
          })
        } catch (e) { log(`register conv execute.after: ${e}`) }
      }

      // ---------------------------------------------------------------------
      // Mode 2: Eval mode (BIOAGENT_SEQ_OPTIONS=1 with staged solver-prompt.txt)
      // Eval fallbacks pass allowConvSeq=false to preserve strict bio21 parity.
      // ---------------------------------------------------------------------
      if (!seqMode) { await registerConversationHooks("BIOAGENT_SEQ_OPTIONS not set", convSeq); removeSelf(); return }
      try { full = readFileSync(promptPath, "utf8") } catch { await registerConversationHooks("no solver-prompt.txt", false); removeSelf(); return }
      const start = full.indexOf(MARK_START)
      const end = start < 0 ? -1 : full.indexOf(MARK_END, start)
      if (start < 0 || end < 0) { await registerConversationHooks("no options block", false); removeSelf(); return }
      const block = full.slice(start, end)
      const body = block.slice(MARK_START.length)
      const parsed = parseOptions(body)
      if (!parsed) { await registerConversationHooks("option letters not A.. in order", false); removeSelf(); return }
      const { letters, options } = parsed
      const qi = full.lastIndexOf("[Question text]:", start)
      const region = full.slice(qi >= 0 ? qi : 0, start).trimEnd()
      const ask = extractAsk(region)
      if (!ask) { await registerConversationHooks("no proposition selection clause (factual/comparative/open)", false); removeSelf(); return }
      const isMultiCue = MULTI_CUE.test(region)
      const isSingleExplicit = SINGLE_EXPLICIT.test(region) && !isMultiCue
      try {
        const stemReplaced = replaceInStem(full.slice(0, start), ask, BLIND).text
        const masked = stemReplaced + FILE_NOTE + full.slice(end)
        writeFileSync(promptPath, masked)
        fileMasked = true
      } catch (e) { await registerConversationHooks(`cannot rewrite solver-prompt.txt (${e})`, false); removeSelf(); return }

      let primarySessionID = null
      const capturePrimary = (event) => {
        if (!primarySessionID && event && typeof event.sessionID === "string" && event.sessionID) {
          primarySessionID = event.sessionID
        }
      }
      const isNonPrimary = (event) => {
        if (!event || typeof event !== "object") return false
        if (event.agent && String(event.agent).toLowerCase() === "verifier") return true
        return Boolean(primarySessionID && typeof event.sessionID === "string" && event.sessionID && event.sessionID !== primarySessionID)
      }

      const eng = createSequentialEngine({
        dir,
        verdictPath,
        hiddenDir,
        hiddenVerdictPath,
        letters,
        options,
        ask,
        block,
        isSingleExplicit,
        revealAllAt,
        minEvidence,
        paceMinSpent,
        paceFactor,
        slowRevealEstReqS,
        slowTurnThresholdS,
        slowTurnMinCount,
        verifyReadyMinRemMs,
        fastVerifyMinRemMs,
        verifyReadyMaxCalls,
        maxRequests,
        limitMs,
        startMs,
        onRevealAll: restoreFile,
        log,
      })

      let promptHooked = false
      try {
        await ctx.session.hook("prompt", (event) => {
          try {
            if (!event || isNonPrimary(event)) return
            capturePrimary(event)
            const p = event.prompt
            if (p && typeof p.text === "string" && p.text.includes(block)) {
              p.text = replaceInStem(p.text, ask, BLIND).text
              p.text = replaceOnce(p.text, block, PLACEHOLDER).text
              promptHooked = true
            }
          } catch (e) { log(`prompt: ${(e && e.stack) || e}`) }
        })
      } catch (e) { log(`register prompt hook: ${e}`) }

      try {
        await ctx.session.hook("compaction", (event) => {
          if (!event || isNonPrimary(event)) return
          eng.persistedReveal = false
        })
      } catch (e) { log(`register compaction: ${e}`) }

      try {
        await ctx.permission.hook("evaluate", (event) => {
          try {
            if (!event) return
            if (isNonPrimary(event)) {
              if (referencesVerdictsFile(event)) {
                event.effect = "deny"
                event.message = VERDICT_DENY_MSG
                log(`denied non-primary permission (${event.sessionID || event.agent || "?"}) for option_verdicts`)
              }
              return
            }
            eng.markLatency()
          } catch (e) { log(`permission.evaluate: ${(e && e.stack) || e}`) }
        })
      } catch (e) { log(`register permission.evaluate: ${e}`) }

      try {
        await ctx.tool.hook("execute.before", (event) => {
          if (!event) return
          if (isNonPrimary(event)) {
            if (referencesVerdictsFile(event)) {
              log(`blocked non-primary tool (${event.tool || "?"} / ${event.sessionID || event.agent || "?"}) for option_verdicts`)
              throw new Error(VERDICT_DENY_MSG)
            }
            return
          }
          try { eng.markLatency() } catch {}
        })
      } catch (e) { log(`register execute.before: ${e}`) }

      await ctx.session.hook("context", (event) => {
        if (!event || !Array.isArray(event.messages)) return
        if (isNonPrimary(event)) return
        try {
          capturePrimary(event)
          const c = eng.incCalls()
          if (eng.failed) {
            swapUserMessages(event.messages, PLACEHOLDER, block, false)
            swapUserMessages(event.messages, BLIND, ask, true)
            return
          }
          const a = swapUserMessages(event.messages, PLACEHOLDER, eng.initialRender, false)
          const b = swapUserMessages(event.messages, block, eng.initialRender, false)
          swapUserMessages(event.messages, ask, BLIND, true)
          if (c === 1) {
            log(`active: ${eng.n} options; primarySessionID=${primarySessionID || "?"}; revealAllAt=${revealAllAt}; paceMin=${paceMinSpent}; paceFactor=${paceFactor}; slowEst=${slowRevealEstReqS}s; slowMinCnt=${slowTurnMinCount}; prompt hooked ${promptHooked}; edits ${a}+${b}`)
          }
          if (!eng.allShown && eng.shouldPressureReveal()) {
            eng.forcePressureReveal()
          }
          if (eng.allShown && !eng.persistedReveal) {
            injectTrailingText(event.messages, eng.renderReveal())
          }
        } catch (e) {
          log(`context: ${(e && e.stack) || e}`)
          eng.failed = true
          restoreFile()
          try {
            swapUserMessages(event.messages, PLACEHOLDER, block, false)
            swapUserMessages(event.messages, BLIND, ask, true)
          } catch {}
        }
      })

      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || !event.result || eng.failed) return
          if (isNonPrimary(event)) {
            eng.redactVerdictsFromResult(event)
            return
          }
          if (event.tool !== "subagent") eng.markLatency()
          let text = null
          if (!eng.allShown) {
            const st = eng.advance()
            if (st === "next") text = eng.nextNotice()
            else if (st === "all" || st === "pressure") { eng.archiveVerdictsForBlindIsolation(); eng.persistedReveal = true; text = eng.renderReveal() }
            else {
              const parts = []
              const ph = eng.parseHint()
              if (ph) parts.push(ph)
              const pn = eng.paceNote()
              if (pn) parts.push(pn)
              if (parts.length) text = parts.join("\n")
            }
          } else if (!eng.persistedReveal) {
            eng.persistedReveal = true
            text = eng.renderReveal()
          }
          if (!text) return
          const c0 = event.result.content
          if (typeof c0 === "string") {
            event.result = { ...event.result, content: c0 ? `${c0}\n${text}` : text }
          } else {
            const content = Array.isArray(c0) ? c0 : []
            event.result = { ...event.result, content: [...content, { type: "text", text: `\n${text}` }] }
          }
        } catch (e) { log(`execute.after: ${(e && e.stack) || e}`) }
      })
    } catch (e) {
      log(`setup: ${(e && e.stack) || e}`)
      restoreFile()
    }
    removeSelf()
  },
}

// seq-options v9 (opencode 2.1.4 server plugin): sequential, one-at-a-time option judgement for proposition MCQs.
//
// Razor-minimal v65-oc build anchored on v62-oc (v6):
//   - Preserves 100% of v62-oc: surgical `redactVerdictText()` (0 FP on scientific tables), `verifyReadyMaxCalls=58`,
//     persistent pressure-reveal & `session.compaction` survival, `[A-J]`, CN `{0,35}`, 3-layer blind verifier isolation,
//     Winsorized `getEstReqS()`, sustained 2-of-3 slow-reveal @115s, `revealAllAt=0.78`, structured ledger + <=2-check tie-breaker.
//   - Cherry-picks ONLY two verified additions:
//     (1) `inactiveRemindAtCall = 12`: one-shot non-blocking verifier reminder at call 12 in inactive mode when
//         `BIOAGENT_SEQ_OPTIONS=1` and no subagent has run yet.
//     (2) `hasWorkspaceFiguresInDir(dir)`: explicit high-DPI labeled panel `--montage` PNG handoff when workspace has figures.
//   - Explicitly omits post-verifier wrap-up nudge. Zero literal benchmark tag names.
//
// Generic structure only; never reads question IDs or entities. Active only when env BIOAGENT_SEQ_OPTIONS=1.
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
  try {
    return readdirSync(dir).some((f) => /\.(?:png|jpe?g|webp|tiff?|gif)$/i.test(f))
  } catch {
    return false
  }
}
export const VERIFY_READY_TAG = "[verify-ready]"
export const VERDICT_FILE_RE = /(?:option_verdicts|\.seq-options-verdicts)/i
export const VERDICT_WILDCARD_RE = /(?:(?:^|[\s"'`\/])\*\.md\b|(?:cat|head|tail|less|more|grep|rg|awk|sed)\b[^\n]*\*\.md\b)/i
export const VERDICT_DENY_MSG =
  "[seq-options] Blind verifier isolation: non-primary sessions cannot access option_verdicts.md. Judge every option independently from primary workspace files, figures, and literature."
export const REDACTED_VERDICT_LINE = "[seq-options] Redacted primary session verdict scratch content."
export const FORMAT_REMINDER =
  "Format check: emit the final answer strictly matching the exact option letter(s) and output template specified in [Output format] (no extra alternatives or malformed tags)."

const MARK_START = "[Options]:"
const MARK_END = "Please first provide the analysis process"
const PLACEHOLDER = "[Options]:\n(SEQ-OPTIONS: the harness shows the answer options in this message, one at a time.)\n\n"
const FILE_NOTE = "[Options]:\n(The answer options are shown one at a time in the task message, not in this file. Follow the instructions there.)\n\n"
const BLIND = "（本题的选择要求暂不显示：请先逐项判断每个选项陈述本身是否成立，全部判定后会显示选择要求。）"

const OPTION_START = /(^|\n)[ \t]*["“']?(?:选项\s*)?[(（]?([A-J])[)）]?[ \t]*[\.．、，,:：。)）]/g
const INLINE_OPTION_START = /(^|[。！？!?;；\n\s])["“']?([A-J])\.\s+/g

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
const SUPERLATIVE = /(?:最(?:为)?(?:正确|合理|准确|符合|恰当|贴切|可能|接近)|\b(?:most|best|least)\b)/i
const QUESTION_CUE = /[？?]|请问|判断|选择|选出|回答|排序|哪|什么|\b(?:which|what|select|choose)\b/i
const OPEN_ENDED_CUE = /(?:简述|阐述|说明理由|解释原因|说明原因|如何设计|请分析|论述理由|简答|\b(?:explain\s+why|describe\s+how|briefly\s+explain|justify\s+your|discuss\s+why|summarize\s+how|propose\s+an?\s+experiment)\b)/i
const CHOICE_CUE = /(?:哪|选|以下|下列|项|选项|\b(?:which|select|choose|following|option|options)\b)/i

export const CARD_TAIL = /^(?:(?:please\s+)?(?:select|choose)\s+(?:all\s+that\s+apply|one(?:\s+or\s+more)?|the\s+(?:correct|right)\s+option[s]?)|请(?:选择|选出)(?:所有|全部)?(?:正确|错误|符合|不正确)?的?(?:选项|一项|答案))[\s。！？!?.（）()]*$/i
const BARE_TAG = /^(?:多选|单选|select\s+all(?:\s+that\s+apply)?|multiple\s+choice|single\s+choice)[\s。！？!?.]*$/i
const TRAIL_TAG = /(?:[\s。！？!?；;：:（）()]|多选|单选)+$/
const LEAD_TAG = /^(?:[？?。！!；;：:（）()\s]|多选|单选)*/
const SENT_SPLIT = /(?:[。！？!?；;\n]+|(?<!\b(?:Fig|Figs|Tab|No|Vol|Ref|Eq|Dr|Mr|Ms|Mrs|Prof|Suppl))\.(?=\s+[A-Z][a-z]))/

/**
 * Whether a turn says it wants every letter that holds.
 *
 * Measured against the ten bio-cases on 2026-12-23: NONE of the four see-case
 * questions matches. They ask 判断下列错误的是 / 推断下列错误的是, where 的是
 * carries no number -- Chinese states neither one answer nor several, and the
 * cases say which it is only in the line under [Options], a line a conversation
 * never carries. T07..T10 are exactly the questions whose answers came back
 * short, so in a conversation this cue does not fire on the questions that
 * need it, and the note below them is not what fixes them.
 *
 * Matching more words will not close that: the signal is absent from the
 * question, not missing from this list. Making it work means either arming on
 * the presence of an options block whatever the wording, or asking the model to
 * decide how many the question wants before it answers -- neither of which is
 * a regex, and neither of which is measured yet.
 */
export const MULTI_CUE = /多选|多项|（多选）|\(多选\)|有哪些|正确的有|不正确的有|错误的有|select\s+all|which\s+statements/i
export const SINGLE_EXPLICIT = /单选|（单选）|\(单选\)|哪一项|最正确的一项|最准确的一项|which\s+one/i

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
 *
 * Measured on the ten cases: T07..T10 each carry four or five options and ask
 * "判断下列...的是" / "推断下列错误的是", which names no number, and their
 * preamble says outright that the question "may be either single-choice or
 * multiple-choice". Neither MULTI_CUE nor SINGLE_EXPLICIT matches any of them,
 * so nothing was injected and the model answered as if one letter were asked.
 *
 * The count cannot be read off the wording, and must not be guessed: T07's key
 * is the single letter A while T08 and T10 are ABC and T09 is CE, and all four
 * are phrased the same way. So this arms a rule about method -- judge every
 * option, then let the verdicts decide the count -- and never one about how
 * many letters to produce.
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
 * Deliberately says nothing about how many letters to produce. Telling a model
 * the answer "may well be more than one" is right for a question that asked for
 * every statement and wrong for T07, whose key is one letter and whose wording
 * is identical; what both need is that no option goes unexamined.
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

// Surgical redaction: redacts ONLY (a) lines matching verdict filenames, or (b) verdict lines sharing
// >=12 contiguous chars (or exact normalized evidence) with primary's recorded verdictsMap, or raw full
// normalized primary evidence lines (>=16 chars) — never falsely redacting benign scientific table lines!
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

export function parseOptions(body) {
  if (typeof body !== "string" || !body.trim()) return null
  const tryRegex = (re, inlineMode) => {
    const marks = [...body.matchAll(re)]
    if (!marks.length) return null
    const letters = marks.map((m) => m[2])
    const minLen = inlineMode ? 3 : 2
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

export function replaceInStem(text, from, to) {
  if (typeof text !== "string" || !from || from === to) return { text, changed: false }
  const markIdx = text.indexOf(MARK_START)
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

// Appends trailing text without EVER mutating user message 0 (KV-cache safe).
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
      // The one-at-a-time review is an evaluation mode: it rewrites
      // solver-prompt.txt, which only a staged case has, and BIOAGENT_SEQ_OPTIONS
      // is how an evaluation run asks for it. The selection rule of
      // multiSelectNote is not that mode -- it is for the conversations an
      // evaluation run never sees -- so it does not wait for that variable.
      // Setting the variable image-wide would not do instead: budget-guard reads
      // the same name and would put every session on the evaluation budget.
      const multiSelectNote = opt.multiSelectNote === true || opt.multiSelectNote === "1" || opt.multiSelectNote === 1
      // The undeclared-count rule is off unless asked for. Measured on the ten
      // shipped cases it moved T09 from wrong to right and T07 from right to
      // wrong, twice over: it performs the sequential review's mechanical
      // assembly step without the three that make that step safe -- options
      // revealed one at a time, the choice instruction withheld, and every
      // verdict defended in option_verdicts.md under a blind re-check.
      // Assembling unvalidated verdicts turns one bad per-option call straight
      // into a bad answer, and a single-answer question has no second chance to
      // catch it. BIOAGENT_UNDECLARED_COUNT exists so the next measurement costs
      // a restart rather than a new image; it wins over the config either way.
      const undeclaredCountNote =
        process.env.BIOAGENT_UNDECLARED_COUNT === "1" ? true
        : process.env.BIOAGENT_UNDECLARED_COUNT === "0" ? false
        : (opt.undeclaredCountNote === true || opt.undeclaredCountNote === "1" || opt.undeclaredCountNote === 1)
      if (process.env.BIOAGENT_SEQ_OPTIONS !== "1" && !multiSelectNote) { removeSelf(); return }
      const seqMode = process.env.BIOAGENT_SEQ_OPTIONS === "1"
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

      // Lightweight inactive-mode hook (BIOAGENT_SEQ_OPTIONS=1, no sequential option block):
      // One-shot non-blocking early-verifier reminder at call 12 if no subagent has run yet.
      const registerInactiveHooks = async (reason) => {
        // Nothing asked for: register nothing. Inactive mode is meant to cost a
        // session that is not a proposition MCQ exactly zero hooks.
        if (inactiveRemindAtCall <= 0 && !multiSelectNote) {
          log(`${reason}; inactive mode registers nothing (remindAt=0, multiSelectNote off)`)
          return
        }
        log(
          `${reason}; inactive mode armed (remindAt=${inactiveRemindAtCall}, multiSelectNote=${multiSelectNote})`,
        )
        let primarySID = null
        let inactiveCalls = 0
        let seenSubagent = false
        let reminderSent = false
        let multiSelectLogged = false
        const isNonPrim = (ev) => {
          if (!ev || typeof ev !== "object") return false
          if (ev.agent && String(ev.agent).toLowerCase() === "verifier") return true
          return Boolean(primarySID && typeof ev.sessionID === "string" && ev.sessionID && ev.sessionID !== primarySID)
        }
        try {
          await ctx.permission.hook("evaluate", (ev) => {
            if (!ev) return
            if (isNonPrim(ev) || ev.action === "subagent") seenSubagent = true
          })
        } catch {}
        try {
          await ctx.tool.hook("execute.before", (ev) => {
            if (!ev) return
            if (isNonPrim(ev) || String(ev.tool || "").toLowerCase() === "subagent") seenSubagent = true
          })
        } catch {}
        try {
          await ctx.tool.hook("execute.after", (ev) => {
            if (!ev) return
            if (isNonPrim(ev) || String(ev.tool || "").toLowerCase() === "subagent") seenSubagent = true
          })
        } catch {}
        try {
          await ctx.session.hook("context", (ev) => {
            if (!ev || !Array.isArray(ev.messages)) return
            // No options block here, so the one-at-a-time review cannot run: a
            // conversation carries its question in the message, not in a
            // solver-prompt.txt this plugin could mask. The rule it would have
            // enforced is restated instead, on every call rather than once, so
            // that it is still in front of the model at the turn it answers --
            // AGENTS.md carries the same rule in the system prompt, where it
            // has been read and then not followed.
            //
            // This goes before the primary-session bookkeeping below, and is not
            // gated on it: that bookkeeping calls every session after the
            // container's first one non-primary, and a sandbox serves more than
            // one -- the rule belongs to whichever turn asks for every letter,
            // not to the first turn the container happened to see. The blind
            // verifier is the exception: it is handed the question by its parent
            // and audits every option already, and how the parent was told to
            // answer is not something an independent audit should be given.
            const verifierSession = Boolean(ev.agent) && String(ev.agent).toLowerCase() === "verifier"
            if (multiSelectNote && !verifierSession) {
              const userText = userTextOf(ev.messages)
              // An explicit "every statement that holds" gets the stronger note;
              // a question that never states its count gets the one that asks
              // for a verdict per option and nothing about how many letters.
              const note = wantsEveryLetter(userText)
                ? MULTI_SELECT_NOTE
                : (undeclaredCountNote && countUndeclared(userText))
                  ? UNDECLARED_COUNT_NOTE
                  : null
              if (note && injectTrailingText(ev.messages, note)) {
                if (!multiSelectLogged) {
                  multiSelectLogged = true
                  log(note === MULTI_SELECT_NOTE ? `multi-select note injected` : `undeclared-count note injected`)
                }
              }
            }
            if (isNonPrim(ev)) { seenSubagent = true; return }
            if (!primarySID && typeof ev.sessionID === "string" && ev.sessionID) primarySID = ev.sessionID
            inactiveCalls += 1
            if (inactiveRemindAtCall > 0 && !seenSubagent && !reminderSent && inactiveCalls >= inactiveRemindAtCall) {
              reminderSent = true
              injectTrailingText(ev.messages, formatInactiveVerifierReminder(hasWorkspaceFiguresInDir(dir)))
              log(`inactive early-verifier reminder at call ${inactiveCalls}`)
            }
          })
        } catch (e) { log(`register inactive context: ${e}`) }
      }

      promptPath = join(dir, "solver-prompt.txt")
      const verdictPath = join(dir, "option_verdicts.md")
      const hiddenDir = join(dir, ".tmp")
      const hiddenVerdictPath = join(hiddenDir, ".seq-options-verdicts.md")
      if (!seqMode) { await registerInactiveHooks("BIOAGENT_SEQ_OPTIONS not set"); removeSelf(); return }
      try { full = readFileSync(promptPath, "utf8") } catch { await registerInactiveHooks("no solver-prompt.txt"); removeSelf(); return }
      const start = full.indexOf(MARK_START)
      const end = start < 0 ? -1 : full.indexOf(MARK_END, start)
      if (start < 0 || end < 0) { await registerInactiveHooks("no options block"); removeSelf(); return }
      const block = full.slice(start, end)
      const body = block.slice(MARK_START.length)
      const parsed = parseOptions(body)
      if (!parsed) { await registerInactiveHooks("option letters not A.. in order"); removeSelf(); return }
      const { letters, options } = parsed
      const qi = full.lastIndexOf("[Question text]:", start)
      const region = full.slice(qi >= 0 ? qi : 0, start).trimEnd()
      const ask = extractAsk(region)
      if (!ask) { await registerInactiveHooks("no proposition selection clause (factual/comparative/open)"); removeSelf(); return }
      const isMultiCue = MULTI_CUE.test(region)
      const isSingleExplicit = SINGLE_EXPLICIT.test(region) && !isMultiCue
      const n = options.length
      try {
        const stemReplaced = replaceInStem(full.slice(0, start), ask, BLIND).text
        const masked = stemReplaced + FILE_NOTE + full.slice(end)
        writeFileSync(promptPath, masked)
        fileMasked = true
      } catch (e) { await registerInactiveHooks(`cannot rewrite solver-prompt.txt (${e})`); removeSelf(); return }

      // Strict primarySessionID isolation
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

      let shown = 1
      let allShown = false
      let persistedReveal = false
      let failed = false
      let calls = 0
      let why = ""
      let sinceCall = 0
      let lastHintedRaw = ""
      const paced = {}

      // Primary-only Winsorized median-anchored latency tracker (single blip never poisons estReqS)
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

      // Layer 1 blind isolation: archive root option_verdicts.md -> .tmp/.seq-options-verdicts.md and unlink root copy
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

      // Layer 3 blind isolation: redact any leaked primary verdict lines from non-primary tool outputs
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
                if (res.changed) {
                  changed = true
                  return { ...p, text: res.text }
                }
              }
              return p
            })
            if (changed) event.result = { ...event.result, content: out }
          }
        } catch (e) { log(`redactVerdicts: ${e}`) }
      }

      // Sustained slow-reveal gate: requires estReqS >= 115s AND >= 2 of last 3 turns >= 100s
      const isSlowReveal = () => {
        const estReqS = getEstReqS()
        const recentSlowCount = recent3.filter((x) => x >= slowTurnThresholdS).length
        const optsLeft = Math.max(1, n - shown + 1)
        return (
          calls >= 3 &&
          recentSlowCount >= slowTurnMinCount &&
          estReqS >= slowRevealEstReqS &&
          remainingMs() < (optsLeft + 3.0) * estReqS * 1000
        )
      }
      const shouldPressureReveal = () => pressure() >= revealAllAt || isSlowReveal()

      // advance by at most one option per call; returns "next" | "all" | "pressure" | null
      const advance = () => {
        if (failed || allShown) return null
        const { v } = readVerdicts()
        if (shown < n && v[letters[shown - 1]]) { shown += 1; sinceCall = calls; return "next" }
        if (shown >= n && v[letters[n - 1]]) { allShown = true; why = "all-verdicts"; restoreFile(); archiveVerdictsForBlindIsolation(); log(`all verdicts at call ${calls}`); return "all" }
        if (shouldPressureReveal()) {
          const slow = isSlowReveal() && pressure() < revealAllAt
          shown = n; allShown = true; why = "pressure"; restoreFile(); archiveVerdictsForBlindIsolation()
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

      // Static user-message-0 rendering (Option A only): NEVER mutated across turns so KV-cache prefix stays 100% intact.
      const initialRender = `${MARK_START}\nThis multiple-choice question has ${n} options (A–${letters[n - 1]}). The harness shows them one at a time, so that each option is judged on its own merits, with the same scrutiny as every other option.\n\nOptions shown so far (1 of ${n}):\n${optionLines(1)}\n\nHow to proceed:\n1. The question's selection instruction (whether the true or the false statements are to be selected) is withheld until every option has a verdict, so judge each statement only on whether it holds. Do not guess the instruction.\n2. Judge the newest option (${letters[0]}) by itself against the figures, source paper, and established knowledge — not relative to other options. Run a concise 5-dimension falsification check before recording \`${letters[0]}: true|false | <evidence>\`: (a) exact entity/panel/group/condition/time point, (b) value & direction (↑/↓/ns) and statistical significance, (c) whether scope words (only/all/always/proves/necessary/sufficient) or causal claims (causes/because/required for) are actually tested by the experiment. Mark \`true\` if every claim holds (including accurate summaries or reasonable hedged inferences consistent with the data); mark \`false\` if any claim contradicts the data, misstates a value/direction/group/condition/time point/panel, or overstates scope or causality beyond what was tested.\n3. APPEND one line to option_verdicts.md (never overwrite earlier lines): \`${letters[0]}: true | <decisive evidence>\` or \`${letters[0]}: false | <decisive evidence>\`. The harness then shows the next option in that tool result.\n4. ${CONTINUE} Give the final answer only after all ${n} options have a verdict line.\n\n`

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
          return `[harness] All options:\n${optionLines(n)}\n\n(All ${n} options are now shown early because the session budget/time is running low.)\nYour recorded verdicts so far (option_verdicts.md):\n${vs}\n\nThe question's selection instruction is now shown: "${ask}"\n\nJudge ONLY the remaining options without a verdict concisely on their own merits, make sure your final selection matches the selection instruction "${ask}" and your verdicts, then write the final answer in the requested format.\n${FORMAT_REMINDER}${fastVerifyHandoff}`
        }
        const canVerify = remainingMs() >= verifyReadyMinRemMs && calls <= verifyReadyMaxCalls
        const verifyHandoff = canVerify
          ? `\n\n${VERIFY_READY_TAG} MANDATORY blind audit before answering: spawn the blind \`verifier\` subagent once. Before spawning, ${montagePart}, plus (a) the exact unblinded question and all ${n} options, and (b) local workspace paper/text paths alongside resolved source-paper DOI/PMCID so verifier reads local files directly instead of drifting into web search — NEVER share option_verdicts.md or draft verdicts. Instruct verifier to return a compact per-option ledger: \`Option X | true/false | Panel/Axis/Group | Exact Pixel/Value Reading | Falsification Check\`. Falsification-first tie-breaker: on any primary-vs-verifier disagreement, NEVER enter >=4-turn wandering spirals — run at most 2 surgical falsification checks (\`zoom --grid\`/\`measure\`/\`blot\` on the disputed panel + exact local caption/results grep) and weight the blind verifier's fresh visual reading equally to your prior verdict before committing.`
          : ""
        const selfCheck = isSingleExplicit
          ? `Self-check before answering: re-read what the question asks you to select and make sure your final answer follows from your own verdicts and that criterion. Because the stem explicitly asks for one option, if your verdicts yield zero or multiple matching options, re-examine the options side by side to identify any overly strict or overly lenient verdict and update its line with evidence before answering. Otherwise, do not drop or add letters contrary to your verdicts.`
          : `Self-check before answering: re-read what the question asks you to select (polarity and scope) and make sure your final answer follows mechanically from your own verdicts and that criterion. A choice question may have one or multiple matching options—include every option whose verdict matches the selection criterion, and never drop a valid option to force a single letter. If your verdicts yield zero matching options, re-examine the options side by side to identify any overly strict or overly lenient verdict and update its line with evidence before answering. Otherwise, do not drop or add letters contrary to your verdicts.`
        return `[harness] All options:\n${optionLines(n)}\n\nAll ${n} options are shown. Your own recorded verdicts (option_verdicts.md):\n${vs}\n\nThe question's selection instruction is now shown: "${ask}"\n\n${selfCheck} Then write the final answer in the requested format.\n${FORMAT_REMINDER}${verifyHandoff}`
      }

      const swapUser = (messages, from, to, stemOnly = false) => {
        let k = 0
        const fn = stemOnly ? replaceInStem : replaceOnce
        for (const m of messages) {
          if (!m || m.role !== "user") continue
          if (typeof m.content === "string") {
            const res = fn(m.content, from, to)
            if (res.changed) { m.content = res.text; k++ }
          } else if (Array.isArray(m.content)) {
            for (const p of m.content) {
              if (p && p.type === "text" && typeof p.text === "string") {
                const res = fn(p.text, from, to)
                if (res.changed) { p.text = res.text; k++ }
              }
            }
          }
        }
        return k
      }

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
          persistedReveal = false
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
            markLatency()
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
          try { markLatency() } catch {}
        })
      } catch (e) { log(`register execute.before: ${e}`) }

      await ctx.session.hook("context", (event) => {
        if (!event || !Array.isArray(event.messages)) return
        if (isNonPrimary(event)) return
        try {
          capturePrimary(event)
          calls += 1
          ctxAt = Date.now()
          measured = false
          if (failed) {
            swapUser(event.messages, PLACEHOLDER, block, false)
            swapUser(event.messages, BLIND, ask, true)
            return
          }
          // Always render the exact same static initialRender in user message 0 so KV-cache prefix NEVER busts.
          const a = swapUser(event.messages, PLACEHOLDER, initialRender, false)
          const b = swapUser(event.messages, block, initialRender, false)
          swapUser(event.messages, ask, BLIND, true)
          if (calls === 1) {
            log(`active: ${n} options; primarySessionID=${primarySessionID || "?"}; revealAllAt=${revealAllAt}; paceMin=${paceMinSpent}; paceFactor=${paceFactor}; slowEst=${slowRevealEstReqS}s; slowMinCnt=${slowTurnMinCount}; prompt hooked ${promptHooked}; edits ${a}+${b}`)
          }
          if (!allShown && shouldPressureReveal()) {
            const slow = isSlowReveal() && pressure() < revealAllAt
            shown = n
            allShown = true
            why = "pressure"
            restoreFile()
            archiveVerdictsForBlindIsolation()
            log(`reveal-all (${slow ? "slow-latency" : "pressure"}, context fallback) at call ${calls} (estReqS=${getEstReqS().toFixed(1)}s, rem=${Math.round(remainingMs() / 1000)}s)`)
          }
          // Re-inject renderReveal() on EVERY subsequent turn until permanently persisted via execute.after (or after compaction)
          if (allShown && !persistedReveal) {
            injectTrailingText(event.messages, renderReveal())
          }
        } catch (e) {
          log(`context: ${(e && e.stack) || e}`)
          failed = true
          restoreFile()
          try { swapUser(event.messages, PLACEHOLDER, block, false); swapUser(event.messages, BLIND, ask, true) } catch {}
        }
      })

      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || !event.result || failed) return
          if (isNonPrimary(event)) {
            redactVerdictsFromResult(event)
            return
          }
          if (event.tool !== "subagent") markLatency()
          let text = null
          if (!allShown) {
            const st = advance()
            if (st === "next") {
              text = nextNotice()
            } else if (st === "all" || st === "pressure") {
              archiveVerdictsForBlindIsolation()
              persistedReveal = true
              text = renderReveal()
            } else {
              const parts = []
              const ph = parseHint()
              if (ph) parts.push(ph)
              const pn = paceNote()
              if (pn) parts.push(pn)
              if (parts.length) text = parts.join("\n")
            }
          } else if (!persistedReveal) {
            // Persist a prior context-only pressure reveal (or post-compaction reveal) into session history
            persistedReveal = true
            text = renderReveal()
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


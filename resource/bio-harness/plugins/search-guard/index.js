// search-guard v4 (opencode 2.1.4 server plugin): strictly non-blocking advisory nudges against
//   1. repeated failed webfetch / HTML-proxy calls (HTTP 401/403/404/429/503, timeout, or r.jina.ai /
//      search-mirror failures): fires a 1-shot pivot nudge after >=2 failed calls pointing straight to
//      `bio_tools.py oa`, `assets`, `findpaper`, `patent`, `db`, or `tm --preset oligocalc|all` (and
//      reminding to reserve call budget for `verifier`).
//   2. web-search spirals (>=4 searches)
//   3. cloning-loop spirals (>=4 bio_tools.py clonesim iterations without subagent verification)
//
// Preserves all v60/v61 fixes (tightened HTTP WEBFETCH_FAIL_RE with 0 FP on "429 patients" / "404 genes",
// !event.result context flush via pendingNudges, neutralized SEARCH_SPIRAL_NUDGE).
// Never denies or blocks any tool call; scoped to primary session. Generic; fails open.
import { rmSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

export const DEFAULT_WEBFETCH_FAIL_THRESHOLD = 2
export const DEFAULT_SEARCH_SPIRAL_THRESHOLD = 4
export const DEFAULT_CLONESIM_LOOP_THRESHOLD = 4

export const WEBFETCH_NUDGE =
  "[search-guard] >=2 webfetch/proxy calls failed or were blocked — stop scraping HTML or proxy mirrors (e.g., r.jina.ai) and pivot directly to `bio_tools.py oa`, `assets`, `findpaper`, `patent`, `db`, or `tm --preset oligocalc|all` (and reserve call budget for blind `verifier`)."

export const SEARCH_SPIRAL_NUDGE =
  "[search-guard] >=4 web searches used — avoid search spirals. Synthesize already-retrieved primary evidence, inspect figures/tables directly (`zoom`/`blot`/`channels`/`measure`/`table`), or query primary structured tools (`bio_tools.py paper`/`oa`/`assets`/`db`) instead of running more broad searches."

export const CLONESIM_LOOP_NUDGE =
  "[search-guard] >=4 clonesim iterations — consider verifying vector/insert orientation, reading frame, and overhangs with a fresh blind verifier pass or bio_tools.py gibson/goldengate before burning remaining turns."

export const WEBFETCH_FAIL_RE =
  /(?:http(?:\/[\d.]+)?\s*(?:status\s*|error\s*)?(?:401|403|404|429|503)\b|status(?:\s*code)?\s*[:=]?\s*(?:401|403|404|429|503)\b|\b(?:401\s+unauthorized|403\s+forbidden|404\s+not\s+found|429\s+too\s+many\s+requests|503\s+service\s+unavailable|page\s+not\s+found|too many requests|rate[- ]?limit(?:ed)?|timed?\s*out|etimedout|econnreset|aborterror|cloudflare|just a moment|access denied|verify you are human|bot challenge|failed to fetch|could not resolve|ssl\s*error)\b)/i

export const WEBFETCH_MIRROR_URL_RE =
  /(?:^|\/\/|\.)(?:r\.jina\.ai|s\.jina\.ai|bing\.com\/search|duckduckgo\.com\/(?:html|\?)|google\.com\/search)/i

export const WEBFETCH_MIRROR_FAIL_RE =
  /(?:error|warning:\s*target\s+url|failed|empty|captcha|blocked|forbidden|not\s+found|403|404|429|502|503|timed?\s*out|unavailable)/i

export function isWebfetchTool(toolName) {
  return typeof toolName === "string" && /webfetch/i.test(toolName)
}

export function isSearchTool(toolName) {
  return typeof toolName === "string" && /(?:deepseek_search|web_?search|search_web)/i.test(toolName)
}

export function extractWebfetchUrl(event) {
  if (!event || typeof event !== "object") return ""
  const candidates = [
    event.url,
    event.resource,
    event.args && event.args.url,
    event.input && event.input.url,
    event.state && event.state.input && event.state.input.url,
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim()
  }
  return ""
}

export function extractShellCommand(event) {
  if (!event || typeof event !== "object") return ""
  const toolName = String(event.tool || "").toLowerCase()
  if (toolName !== "shell" && toolName !== "bash") return ""
  const candidates = [
    event.command,
    event.cmd,
    event.script,
    event.args && event.args.command,
    event.args && event.args.cmd,
    event.args && event.args.script,
    event.input && event.input.command,
    event.input && event.input.cmd,
    event.input && event.input.script,
    event.state && event.state.input && event.state.input.command,
    event.state && event.state.input && event.state.input.cmd,
    event.state && event.state.input && event.state.input.script,
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c
  }
  return ""
}

export function isClonesimCall(event) {
  const cmd = extractShellCommand(event)
  return Boolean(cmd && /\bbio_tools\.py\s+clonesim\b/i.test(cmd))
}

export function extractResultText(event) {
  if (!event || typeof event !== "object") return ""
  const parts = []
  if (typeof event.error === "string" && event.error) parts.push(event.error)
  else if (event.error && typeof event.error.message === "string") parts.push(event.error.message)
  const res = event.result
  if (typeof res === "string") {
    parts.push(res)
  } else if (res && typeof res === "object") {
    if (typeof res.error === "string") parts.push(res.error)
    if (typeof res.message === "string") parts.push(res.message)
    const c = res.content
    if (typeof c === "string") {
      parts.push(c)
    } else if (Array.isArray(c)) {
      for (const item of c) {
        if (item && typeof item.text === "string") parts.push(item.text)
      }
    }
  }
  return parts.join("\n")
}

export function isWebfetchFailure(event) {
  if (!event || !isWebfetchTool(event.tool)) return false
  if (event.status === "error" || event.status === "failed") return true
  if (event.error) return true
  if (event.result && event.result.isError === true) return true
  const txt = extractResultText(event)
  if (txt && WEBFETCH_FAIL_RE.test(txt)) return true
  const url = extractWebfetchUrl(event)
  if ((url && WEBFETCH_MIRROR_URL_RE.test(url)) || (txt && WEBFETCH_MIRROR_URL_RE.test(txt))) {
    if (!txt || txt.trim().length < 40 || WEBFETCH_MIRROR_FAIL_RE.test(txt)) return true
  }
  return false
}

// Appends trailing advisory notice without EVER mutating user message 0 (KV-cache safe).
export function injectTrailingNotice(messages, text) {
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
  id: "search-guard",
  async setup(ctx) {
    const opt = (ctx && ctx.options) || {}
    const pos = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d }
    const webfetchThreshold = pos(opt.webfetchFailThreshold, DEFAULT_WEBFETCH_FAIL_THRESHOLD)
    const webfetchOneShot = opt.webfetchOneShot !== false
    const webfetchRepeatEvery = pos(opt.webfetchRepeatEvery, 2)
    const searchThreshold = pos(opt.searchSpiralThreshold, DEFAULT_SEARCH_SPIRAL_THRESHOLD)
    const clonesimThreshold = pos(opt.clonesimLoopThreshold, DEFAULT_CLONESIM_LOOP_THRESHOLD)
    const searchRepeatEvery = pos(opt.searchRepeatEvery, 3)
    const clonesimRepeatEvery = pos(opt.clonesimRepeatEvery, 3)
    const warn = (w, e) => { try { process.stderr.write(`search-guard ${w}: ${(e && e.stack) || e}\n`) } catch {} }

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

    const sessions = new Map()
    const getState = (sid) => {
      const k = sid || "?"
      if (!sessions.has(k)) {
        sessions.set(k, {
          webfetchFails: 0,
          webfetchNudged: false,
          searchCalls: 0,
          clonesimCalls: 0,
          usedSubagent: false,
          pendingNudges: [],
        })
      }
      return sessions.get(k)
    }

    try {
      await ctx.session.hook("context", (event) => {
        try {
          if (!event || isNonPrimary(event)) return
          capturePrimary(event)
          const s = getState(event.sessionID || primarySessionID || "?")
          if (s.pendingNudges.length > 0 && Array.isArray(event.messages)) {
            const pending = s.pendingNudges.splice(0, s.pendingNudges.length)
            injectTrailingNotice(event.messages, pending.join("\n"))
          }
        } catch (e) { warn("context", e) }
      })
    } catch (e) { warn("register-context", e) }

    try {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || isNonPrimary(event)) return
          capturePrimary(event)
          const s = getState(event.sessionID || primarySessionID || "?")
          const nudges = []

          if (String(event.tool || "").toLowerCase() === "subagent") {
            s.usedSubagent = true
          }

          if (isWebfetchFailure(event)) {
            s.webfetchFails += 1
            if (webfetchOneShot) {
              if (!s.webfetchNudged && s.webfetchFails >= webfetchThreshold) {
                s.webfetchNudged = true
                nudges.push(WEBFETCH_NUDGE)
              }
            } else if (
              s.webfetchFails === webfetchThreshold ||
              (s.webfetchFails > webfetchThreshold && (s.webfetchFails - webfetchThreshold) % webfetchRepeatEvery === 0)
            ) {
              nudges.push(WEBFETCH_NUDGE)
            }
          }

          if (isSearchTool(event.tool)) {
            s.searchCalls += 1
            if (
              s.searchCalls === searchThreshold ||
              (s.searchCalls > searchThreshold && (s.searchCalls - searchThreshold) % searchRepeatEvery === 0)
            ) {
              nudges.push(SEARCH_SPIRAL_NUDGE)
            }
          }

          if (isClonesimCall(event)) {
            s.clonesimCalls += 1
            if (
              !s.usedSubagent &&
              (s.clonesimCalls === clonesimThreshold ||
                (s.clonesimCalls > clonesimThreshold && (s.clonesimCalls - clonesimThreshold) % clonesimRepeatEvery === 0))
            ) {
              nudges.push(CLONESIM_LOOP_NUDGE)
            }
          }

          if (!nudges.length) return
          if (!event.result) {
            s.pendingNudges.push(...nudges)
            return
          }
          const text = nudges.join("\n")
          const c0 = event.result.content
          if (typeof c0 === "string") {
            event.result = { ...event.result, content: c0 ? `${c0}\n${text}` : text }
          } else {
            const content = Array.isArray(c0) ? c0 : []
            event.result = { ...event.result, content: [...content, { type: "text", text: `\n${text}` }] }
          }
        } catch (e) { warn("execute.after", e) }
      })
    } catch (e) { warn("register-execute-after", e) }

    try { const d = dirname(fileURLToPath(import.meta.url)); if (d.includes(".oc-plugins")) rmSync(d, { recursive: true, force: true }) } catch {}
  },
}


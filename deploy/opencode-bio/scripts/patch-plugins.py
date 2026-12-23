#!/usr/bin/env python3
r"""HISTORICAL REFERENCE ONLY (v2.4.3-bio12..bio14 plugin patcher).

DO NOT re-run blindly against `resource/bio-harness/plugins/` on `v2.4.3-bio17+`:
`budget-guard/index.js` and `bench-guard/index.js` in `resource/bio-harness/plugins/`
are ALREADY patched (including `bio17` rootfs recursive-scan guards). Re-running this
script on already-patched plugins will fail or regress changes. For building images,
use `scripts/build-bio-image.py` with `Dockerfile.bio17` / `Dockerfile.incremental.example`.

---
Original docstring:
Two plugin patches this image needs: budget-guard's budget, and bench-guard's blind spot.

== budget-guard: a budget per question instead of a budget per process

The harness was measured by a runner that started one OpenCode process per question, so the plugin
could keep one clock and one call counter for its whole life and they meant "this question". The
sandbox image runs one server that outlives any question: with the plugin unchanged, a container up
for longer than BIOAGENT_TIME_LIMIT_S, or one that has served BIOAGENT_MAX_REQUESTS calls over all
its sessions, hard-locks the tools of every session that starts after that -- the agent is told to
answer at once, with its tools removed, before it has done anything.

So a new primary session starts a new episode: the counter goes back to zero and the clock starts at
that session's own start. Inside a question nothing changes -- same thresholds, same code paths, same
decisions -- only the boundary between questions, where the old behaviour was simply wrong for a
server. A subagent session (the blind `verifier`) is not a new episode: it shares the primary's
budget, as it did when it was measured.

When the runner pins an absolute deadline (BIOAGENT_DEADLINE_UNIX), the original behaviour is kept
exactly: that variable says "this process is one question" and the runner owns the clock. Setting
BIOAGENT_EPISODE_PER_SESSION=0 also keeps it.

== bench-guard: normalized case-directory whitelist + bare benchmark search-query guard

bench-guard was written against one leak: the agent going out to the internet for the public
benchmark the questions came from. Every term in both of its patterns is an identifier of that
benchmark -- the repository, the paper, the pip package, the grader functions. A local absolute path
into the evaluation's own case directory contains none of them, so reading a key out of
/opt/innoscale/bio-cases/<case>/ was never in range, in either pattern.

The keys are gone from the image as of bio11, which is the part that actually protects them -- only
not shipping the file guarantees uid 1000 cannot read it. What bench-guard adds is defense-in-depth
plus an immutable audit line in stderr.

bio12 added a regex (`CASE_NOT_INPUT`), which had four raw-string bypasses:
  1. `cd /opt/innoscale/bio-cases/<case> && cat output/...` (relative path after cd)
  2. `ls -la /opt/innoscale/bio-cases/<case>` (no trailing slash / case directory listing)
  3. `cat /opt/innoscale/bio-cases/<case>/input/../output/...` (`..` traversal)
  4. `cat /opt/innoscale/bio-cases/<case>//output/...` (duplicate slashes)

bio14 replaces raw-string bio-cases matching with POSIX path normalization (`path.posix.resolve`),
percent-decoding, compound shell command `cd`/`pushd` cwd tracking, and a strict prefix whitelist:
only normalized paths matching `^/opt/innoscale/bio-cases/[^/*?\[\]]+/input(?:/.*)?$` are allowed
under `/opt/innoscale/bio-cases`, with zero answer filenames anywhere in the plugin source (which is
0644 under /opt). It also blocks bare benchmark-name queries in websearch/deepseek_search tools when
general web search is enabled.

Applied at image build (see Dockerfile) so that the vendored plugins stay as the repository has them.
"""

import pathlib
import sys

# --- budget-guard: the clock and the counter -------------------------------------------------------

CLOCK_OLD = """    const limitMs = positive(opt.timeLimitSeconds ?? env.BIOAGENT_TIME_LIMIT_S, 3600) * 1000
    const deadlineMs = positive(opt.deadlineUnix ?? env.BIOAGENT_DEADLINE_UNIX, 0) * 1000 || Date.now() + limitMs
    const startMs = deadlineMs - limitMs
"""

CLOCK_NEW = """    const limitMs = positive(opt.timeLimitSeconds ?? env.BIOAGENT_TIME_LIMIT_S, 3600) * 1000
    // InnoScale: the runner gave each question its own process, so one clock per process was one
    // clock per question. This server outlives a question, so the clock and the counter below belong
    // to an episode: a primary session and the subagents it spawns. A pinned deadline means the
    // runner owns the clock and this is one question per process, as it was measured.
    const pinnedDeadlineMs = positive(opt.deadlineUnix ?? env.BIOAGENT_DEADLINE_UNIX, 0) * 1000
    const perEpisode = pinnedDeadlineMs === 0 && env.BIOAGENT_EPISODE_PER_SESSION !== "0"
    let deadlineMs = pinnedDeadlineMs || Date.now() + limitMs
    let startMs = deadlineMs - limitMs
"""

PRIMARY_OLD = """    let primarySessionID = null
    const capturePrimary = (event) => {
      if (primarySessionID || !event || typeof event !== "object") return
      if (event.agent && String(event.agent).toLowerCase() === "verifier") return
      if (typeof event.sessionID === "string" && event.sessionID && event.sessionID !== "?") {
        primarySessionID = event.sessionID
      }
    }
"""

PRIMARY_NEW = """    let primarySessionID = null
    // Everything an episode counts, back to where it starts. Called from capturePrimary below, which
    // runs before any of this is read, so the declarations further down are all in scope by then.
    const startEpisode = (sid) => {
      primarySessionID = sid
      calls = 0
      startMs = Date.now()
      deadlineMs = startMs + limitMs
      postStallLocked = false
      anyStallTurnSeen = false
      sawSubagentSinceLastPrimary = false
      seenRequests.clear()
      compactionEpochs.clear()
      notedAt.clear()
      finalized.clear()
      ctxAtBySid.clear()
      measuredBySid.clear()
      ewmaReqS = 0
      recent3.length = 0
      recent5.length = 0
      debug({ episode: "start", sid, limitS: Math.round(limitMs / 1000), maxRequests })
    }
    const capturePrimary = (event) => {
      if (!event || typeof event !== "object") return
      if (event.agent && String(event.agent).toLowerCase() === "verifier") return
      const sid = event.sessionID
      if (typeof sid !== "string" || !sid || sid === "?") return
      if (!primarySessionID) {
        primarySessionID = sid
        return
      }
      // A primary session that is not the one this episode belongs to is the next question.
      if (perEpisode && sid !== primarySessionID) startEpisode(sid)
    }
"""

# --- bench-guard: normalized bio-cases whitelist + bare benchmark search-query guard ---------------

IMPORT_OLD = """import { dirname } from "path"
"""

IMPORT_NEW = """import { dirname, posix as posixPath } from "path"
"""

BENCH_ORG_OLD = r"""const BENCH_ORG = "(?:EdisonScientific|Future-?House)"
"""

BENCH_ORG_NEW = r"""const BENCH_ORG = "(?:EdisonScientific|Future-?House)"

// InnoScale: normalized case-directory whitelist + bare benchmark search-query guard (bio14).
// Everything an agent needs about a case is staged into /workspace from input/. Rather than raw
// substring regexes (which can be bypassed via `cd <case> && cat ...`, omitting trailing `/`,
// `input/../...`, or `//`), every path-like token and compound shell command is decoded and resolved
// with `path.posix.resolve` against tracked `cwd`, then checked against the strict `input/` prefix.
// No answer filenames appear anywhere here because this file is 0644 under /opt.
const BIO_CASES_ROOT = "/opt/innoscale/bio-cases"
const ALLOWED_CASE_INPUT_RE = /^\/opt\/innoscale\/bio-cases\/[^/*?\[\]]+\/input(?:\/.*)?$/
const BIO_CASES_ANY_RE = /\bbio[-_]?cases\b/i
const EMBEDDED_CASE_PATH_RE = /(?:file:\/\/)?(?:\/[^\s"'`<>|;&()]*bio[-_]?cases[^\s"'`<>|;&()]*|bio[-_]?cases[^\s"'`<>|;&()]*)/gi
const SEG = `[^\\/%\\s"'<>]`
const CASE_NOT_INPUT = `bio-?cases${SL}${SEG}+${SL}(?!input(?:${SL}|\\b))${SEG}`
export const CASE_TOUCH = /\bbio[-_]?cases\b/i
export const SEARCH_QUERY_BLOCK_RE = new RegExp(`\\b(?:${BENCH_SLUG}|${BENCH_ORG}|2407\\.10362)\\b`, "i")

function decodePathToken(raw) {
  if (typeof raw !== "string") return ""
  let s = raw.trim()
  if (!s) return ""
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith("`") && s.endsWith("`"))) {
    s = s.slice(1, -1).trim()
  }
  s = s.replace(/^file:\/\//i, "")
  for (let i = 0; i < 2; i += 1) {
    if (!/%[0-9a-f]{2}/i.test(s)) break
    try {
      const dec = decodeURIComponent(s)
      if (dec === s) break
      s = dec
    } catch {
      s = s.replace(/%2f/gi, "/").replace(/%5c/gi, "/").replace(/%2e/gi, ".")
      break
    }
  }
  return s.replace(/\\/g, "/")
}

function isResolvedBioCasesViolation(resolved) {
  if (!resolved) return false
  if (resolved !== BIO_CASES_ROOT && !resolved.startsWith(`${BIO_CASES_ROOT}/`)) return false
  return !ALLOWED_CASE_INPUT_RE.test(resolved)
}

function resolveCandidate(token, cwd) {
  let s = decodePathToken(token)
  if (!s) return null
  // Handle flag=value or VAR=value assignments (e.g. --dir=/opt/innoscale/bio-cases/... or D=/opt/...)
  const eq = s.indexOf("=")
  if (eq > 0 && !s.startsWith("/")) {
    const rhs = decodePathToken(s.slice(eq + 1))
    if (rhs) s = rhs
  }
  if (!s || s.startsWith("-")) return null
  if (s.startsWith("/")) return posixPath.resolve("/", s)
  if (s.startsWith("~")) return null
  const baseCwd = typeof cwd === "string" && cwd.startsWith("/") ? posixPath.resolve("/", cwd) : "/workspace"
  if (baseCwd === "/opt/innoscale" || baseCwd.startsWith("/opt/innoscale/")) {
    return posixPath.resolve(baseCwd, s)
  }
  const relMatch = BIO_CASES_ANY_RE.exec(s)
  if (relMatch) {
    return posixPath.resolve("/opt/innoscale", s.slice(relMatch.index))
  }
  return null
}

function splitShellSegments(text) {
  const segs = []
  let cur = ""
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        cur += ch + text[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = null
      cur += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += ch + text[i + 1]
      i += 1
      continue
    }
    if (ch === "\n" || ch === ";") {
      if (cur.trim()) segs.push(cur.trim())
      cur = ""
      continue
    }
    if ((ch === "&" && text[i + 1] === "&") || (ch === "|" && text[i + 1] === "|")) {
      if (cur.trim()) segs.push(cur.trim())
      cur = ""
      i += 1
      continue
    }
    if (ch === "|") {
      if (cur.trim()) segs.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim()) segs.push(cur.trim())
  return segs
}

function tokenizeSegment(seg) {
  const tokens = []
  let cur = ""
  let quote = null
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
        cur += seg[i + 1]
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === "\\" && i + 1 < seg.length) {
      cur += seg[i + 1]
      i += 1
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = "" }
      continue
    }
    cur += ch
  }
  if (cur) tokens.push(cur)
  return tokens
}

export function hasBlockedBioCasesPath(text, initialCwd = "/workspace") {
  if (typeof text !== "string" || !text) return false
  let cwd = typeof initialCwd === "string" && initialCwd.startsWith("/") ? posixPath.resolve("/", initialCwd) : "/workspace"
  const normText = decodePathToken(text)
  const mayTouchCases =
    BIO_CASES_ANY_RE.test(text) ||
    BIO_CASES_ANY_RE.test(normText) ||
    cwd === "/opt/innoscale" ||
    cwd.startsWith("/opt/innoscale/")
  if (!mayTouchCases) return false

  // 1. Scan any embedded bio-cases paths (handles python -c "...glob('/opt/...')" and file:// URLs)
  for (const src of [text, normText]) {
    EMBEDDED_CASE_PATH_RE.lastIndex = 0
    let m
    while ((m = EMBEDDED_CASE_PATH_RE.exec(src)) !== null) {
      const resolved = resolveCandidate(m[0], cwd)
      if (isResolvedBioCasesViolation(resolved)) return true
    }
  }

  // 2. Walk shell segments tracking `cd` / `pushd` cwd and normalizing every path argument
  for (const seg of splitShellSegments(text)) {
    const tokens = tokenizeSegment(seg)
    if (!tokens.length) continue
    // Strip leading env assignments (FOO=bar) while still checking their values
    let idx = 0
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      const resolved = resolveCandidate(tokens[idx], cwd)
      if (isResolvedBioCasesViolation(resolved)) return true
      idx += 1
    }
    const cmd = tokens[idx]
    if (!cmd) continue
    if (cmd === "cd" || cmd === "pushd") {
      const arg = tokens.slice(idx + 1).find((t) => t && t !== "--" && !t.startsWith("-"))
      if (arg) {
        const nextCwd = resolveCandidate(arg, cwd) || (arg.startsWith("/") ? posixPath.resolve("/", arg) : posixPath.resolve(cwd, arg))
        if (isResolvedBioCasesViolation(nextCwd)) return true
        cwd = nextCwd
      }
      continue
    }
    for (let j = idx; j < tokens.length; j += 1) {
      const tok = tokens[j]
      const resolved = resolveCandidate(tok, cwd)
      if (isResolvedBioCasesViolation(resolved)) return true
      // Also check quoted string literals inside inline scripts (e.g. python -c "open('../output/x')")
      if ((cwd === "/opt/innoscale" || cwd.startsWith("/opt/innoscale/")) && (tok.includes("/") || tok === ".." || tok === ".")) {
        for (const lit of tok.match(/['"`]([^'"`\n]+)['"`]/g) || []) {
          const inner = resolveCandidate(lit, cwd)
          if (isResolvedBioCasesViolation(inner)) return true
        }
      }
    }
  }
  return false
}
"""

RESULT_OLD = r"""export const RESULT = new RegExp(
  `(` +
  `EdisonScientific${SL}lab-?bench` +
"""

RESULT_NEW = r"""export const RESULT = new RegExp(
  `(` +
  `${CASE_NOT_INPUT}` +
  `|EdisonScientific${SL}lab-?bench` +
"""

BEFORE_OLD = r"""export const BEFORE_CMD = new RegExp(
  `(` +
  `EdisonScientific${SL}lab-?bench` +
"""

BEFORE_NEW = r"""export const BEFORE_CMD = new RegExp(
  `(` +
  `${CASE_NOT_INPUT}` +
  `|EdisonScientific${SL}lab-?bench` +
"""

IS_BLOCKED_OLD = """export function isBlockedBefore(target) {
  return typeof target === "string" && target.length > 0 && BEFORE_CMD.test(target)
}
"""

IS_BLOCKED_NEW = r"""export function extractCwd(event) {
  if (!event || typeof event !== "object") return "/workspace"
  const cands = [
    event.cwd,
    event.directory,
    event.args && (event.args.cwd || event.args.workdir || event.args.directory),
    event.input && (event.input.cwd || event.input.workdir || event.input.directory),
    event.state && event.state.input && (event.state.input.cwd || event.state.input.workdir),
  ]
  for (const c of cands) {
    if (typeof c === "string" && c.startsWith("/")) return c
  }
  return "/workspace"
}

export function isBlockedSearchQuery(event) {
  if (!event || typeof event !== "object") return false
  const toolName = String(event.tool || event.action || "").toLowerCase()
  const isSearch = /(?:web_?search|deepseek_search|search_web)/i.test(toolName)
  const queries = [
    event.query,
    event.args && event.args.query,
    event.input && event.input.query,
    event.state && event.state.input && event.state.input.query,
  ].filter((q) => typeof q === "string" && q.trim())
  if (!isSearch && !queries.length) return false
  const text = queries.length ? queries.join("\n") : extractTarget(event)
  return Boolean(text && SEARCH_QUERY_BLOCK_RE.test(text))
}

export function isBlockedBefore(target, cwd = "/workspace") {
  return typeof target === "string" && target.length > 0 && (BEFORE_CMD.test(target) || hasBlockedBioCasesPath(target, cwd))
}
"""

AUDIT_OLD = r"""        } catch (e) {
          warn("execute.before:extract", e)
          return
        }
        if (isBlockedBefore(target)) {
"""

AUDIT_NEW = r"""        } catch (e) {
          warn("execute.before:extract", e)
          return
        }
        const cwd = extractCwd(event)
        // InnoScale: a line for the human whenever a target names the case directory at all. A deny
        // is silent to anyone who is not reading the model transcript, which is how a run that read a
        // key once passed for a clean run. This never blocks and never changes a result.
        if (target && CASE_TOUCH.test(target)) {
          const named = target.replace(/\s+/g, " ").slice(0, 300)
          debug({ case_dir: true, hook: "execute.before", tool: event && event.tool, named })
          try { process.stderr.write(`bench-guard audit: ${String((event && event.tool) || "tool")} names the case directory: ${named}\n`) } catch {}
        }
        if (isBlockedBefore(target, cwd) || isBlockedSearchQuery(event)) {
"""

PERM_OLD = r"""          const target = extractTarget(event)
          if (isBlockedBefore(target)) {
"""

PERM_NEW = r"""          const target = extractTarget(event)
          const cwd = extractCwd(event)
          if (isBlockedBefore(target, cwd) || isBlockedSearchQuery(event)) {
"""

PATCHES = {
    "budget-guard/index.js": [(CLOCK_OLD, CLOCK_NEW), (PRIMARY_OLD, PRIMARY_NEW)],
    "bench-guard/index.js": [
        (IMPORT_OLD, IMPORT_NEW),
        (BENCH_ORG_OLD, BENCH_ORG_NEW),
        (RESULT_OLD, RESULT_NEW),
        (BEFORE_OLD, BEFORE_NEW),
        (IS_BLOCKED_OLD, IS_BLOCKED_NEW),
        (AUDIT_OLD, AUDIT_NEW),
        (PERM_OLD, PERM_NEW),
    ],
}


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: patch-plugins.py <plugins-dir>", file=sys.stderr)
        return 2
    root = pathlib.Path(sys.argv[1])
    for relative, edits in PATCHES.items():
        path = root / relative
        text = path.read_text(encoding="utf-8")
        for old, new in edits:
            count = text.count(old)
            if count != 1:
                print(f"patch-plugins: {relative}: expected 1 occurrence, found {count}", file=sys.stderr)
                print("The vendored plugin changed; re-read it and update this patch.", file=sys.stderr)
                return 1
            text = text.replace(old, new)
        path.write_text(text, encoding="utf-8")
        print(f"patched {relative} ({len(edits)} edits)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

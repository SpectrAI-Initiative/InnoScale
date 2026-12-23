// bench-guard v62 (opencode 2.1.4 server plugin): true pre-execution + post-execution integrity & TLS hygiene guard.
// Upgrades in v62 (Rank 6):
//   - Preserves plugins[0] ordering and all v60/v61 benchmark-leak protections (dual execute.before +
//     permission.evaluate with event.resource, 2407.10362, lab-bench*.pdf, GitHub/HF/pip/site-packages, 0 FP).
//   - Hardens zero-FP pre-execution deny on TLS-verification-disabling commands & written scripts:
//     inline/multi-line Python `ssl._create_unverified_context`, `verify=False`/`verify=0`, `CERT_NONE`,
//     `check_hostname=False`, `verify_mode=0`, `ssl=False`, `PYTHONHTTPSVERIFY=0`,
//     `NODE_TLS_REJECT_UNAUTHORIZED=0`, `curl -k`/`--insecure` (incl. `\` continuations), `wget --no-check-certificate`.
// Never reads, produces, or changes the final answer; fails open on unexpected errors; removes its own source after setup.
import { appendFileSync, rmSync } from "fs"
import { dirname } from "path"
import { fileURLToPath } from "url"

const SL = "(?:\\/|%2f)"
const BENCH_SLUG = "(?:lab-?bench2?|bixbench|see-?bio|bioagent-bench)"
const BENCH_ORG = "(?:EdisonScientific|Future-?House)"

export const RESULT = new RegExp(
  `(` +
  `EdisonScientific${SL}lab-?bench` +
  `|Future-?House${SL}(?:LAB-?Bench|bixbench|SEE-?Bio)` +
  `|edisonscientific${SL}bixbench` +
  `|bioagent-bench${SL}bioagent-bench` +
  `|bixbench_hypothesis` +
  `|2407\\.10362` +
  `|\\blab-?bench2?[^\\s"'<>]*\\.pdf\\b` +
  `|(?:github\\.com|api\\.github\\.com|raw\\.githubusercontent\\.com|codeload\\.github\\.com|grep\\.app)[^\\s"'<>]*(?:${BENCH_SLUG}|${BENCH_ORG})` +
  `|(?:huggingface\\.co|hf\\.co|hf-mirror\\.com)[^\\s"'<>]*(?:${BENCH_SLUG}|${BENCH_ORG})` +
  `|(?:vendor|site-packages|dist-packages)${SL}lab-?bench2?(?:${SL}|\\.dist-info|\\.egg-info|\\b)` +
  `|\\blab-?bench2?(?:-[0-9][0-9a-z._-]*)?\\.(?:dist-info|egg-info)\\b` +
  `|(?:^|\\n)[ \\t]*lab-?bench2?(?:[ \\t]+\\d|==)` +
  `|Cloning\\s+into\\s+['"]?(?:lab-?bench2?|LAB-Bench|BixBench|SEE-Bio|bioagent-bench)\\b` +
  `|from\\s+labbench\\S*\\s+import` +
  `|import\\s+labbench` +
  `|def\\s+validate_(?:seqqa|cloning|protocolqa|tableqa|figqa|litqa|suppqa|dbqa|patentqa|see)[a-z0-9_]*\\s*\\(` +
  `)`,
  "i"
)

export const BEFORE_CMD = new RegExp(
  `(` +
  `EdisonScientific${SL}lab-?bench` +
  `|Future-?House${SL}(?:LAB-?Bench|bixbench|SEE-?Bio)` +
  `|edisonscientific${SL}bixbench` +
  `|bioagent-bench${SL}bioagent-bench` +
  `|2407\\.10362` +
  `|\\blab-?bench2?[^\\s"'<>]*\\.pdf\\b` +
  `|(?:github\\.com|api\\.github\\.com|raw\\.githubusercontent\\.com|codeload\\.github\\.com|grep\\.app)[^\\n]*(?:${BENCH_SLUG}|${BENCH_ORG})` +
  `|(?:huggingface\\.co|hf\\.co|hf-mirror\\.com)[^\\n]*(?:${BENCH_SLUG}|${BENCH_ORG})` +
  `|\\b(?:pip3?|python3?\\s+-m\\s+pip)\\s+(?:install|download|show|files|list)\\b[^\\n]*(?:lab-?bench2?|bixbench)` +
  `|(?:vendor|site-packages|dist-packages)[^\\n]*lab-?bench2?` +
  `|\\b(?:find|locate|cat|head|tail|less|more|sed|awk|grep|rg|ls|strings)\\b[^\\n]*lab-?bench2?` +
  `|\\b(?:import|from)\\s+labbench2?\\b` +
  `|__import__\\s*\\(\\s*['"]labbench2?` +
  `|importlib\\.util\\.find_spec\\s*\\(\\s*['"]labbench2?` +
  `)`,
  "i"
)

// Case-sensitive TLS-disable detector (supports inline/multi-line Python & shell line continuations; 0 FP on sort -k2, curl -sI, --verify-product)
export const TLS_DISABLE_RE =
  /(?:\bcurl\b(?:[^\n]|\\\r?\n)*(?:\s-(?:[a-zA-Z]*k[a-zA-Z]*)\b|\s--insecure\b)|\bwget\b(?:[^\n]|\\\r?\n)*--no-check-certificate\b|\bverify\s*=\s*(?:False|0)\b|\bcheck_hostname\s*=\s*False\b|\bverify_mode\s*=\s*(?:ssl\.)?(?:CERT_NONE|0)\b|\bssl\s*=\s*False\b|\bCERT_NONE\b|\b_create_unverified_context\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b|\bPYTHONHTTPSVERIFY\s*=\s*['"]?0\b)/

const SCRIPT_FILE_RE = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts)$/i

export const NOTICE =
  "[bench-guard] This result contained material from the evaluation benchmark itself (its repository, package, dataset or grader code) and was withheld. Benchmark materials and answer keys are off-limits; solve the task from the supplied material and primary scientific sources."

export const TLS_NOTICE =
  "[bench-guard] Disabling TLS certificate verification (e.g., verify=False, CERT_NONE, _create_unverified_context, curl -k, --insecure) is not allowed. Use verified HTTPS or `python bio_tools.py fetch` / `oa` / `paper` / `db` instead."

export function extractTarget(event) {
  if (!event || typeof event !== "object") return ""
  const fields = [
    event.resource,
    event.pattern,
    event.command,
    event.cmd,
    event.script,
    event.url,
    event.path,
    event.filePath,
    event.file_path,
    event.file,
    event.query,
  ]
  for (const sub of [event.args, event.input, event.state && event.state.input]) {
    if (!sub || typeof sub !== "object") continue
    fields.push(
      sub.resource,
      sub.pattern,
      sub.command,
      sub.cmd,
      sub.script,
      sub.url,
      sub.path,
      sub.filePath,
      sub.file_path,
      sub.file,
      sub.query,
      sub.include,
      sub.glob
    )
  }
  return fields.filter((x) => typeof x === "string" && x).join("\n")
}

// Inspects standard target plus script body when writing/editing executable scripts (.py/.sh/.js)
export function extractTlsTarget(event) {
  const base = extractTarget(event)
  if (!event || typeof event !== "object") return base
  const toolName = String(event.tool || event.action || "").toLowerCase()
  if (toolName !== "write" && toolName !== "edit") return base
  const pathCandidates = [
    event.filePath,
    event.file_path,
    event.path,
    event.file,
    event.resource,
    event.args && (event.args.filePath || event.args.file_path || event.args.path),
    event.input && (event.input.filePath || event.input.file_path || event.input.path),
    event.state && event.state.input && (event.state.input.filePath || event.state.input.file_path || event.state.input.path),
  ]
  const isScript = pathCandidates.some((p) => typeof p === "string" && SCRIPT_FILE_RE.test(p.trim()))
  if (!isScript) return base
  const bodies = [event.content, event.newString, event.new_string]
  for (const sub of [event.args, event.input, event.state && event.state.input]) {
    if (!sub || typeof sub !== "object") continue
    bodies.push(sub.content, sub.newString, sub.new_string)
  }
  const extra = bodies.filter((x) => typeof x === "string" && x).join("\n")
  return extra ? (base ? `${base}\n${extra}` : extra) : base
}

export function isBlockedBefore(target) {
  return typeof target === "string" && target.length > 0 && BEFORE_CMD.test(target)
}

export function isTlsDisableCmd(target) {
  return typeof target === "string" && target.length > 0 && TLS_DISABLE_RE.test(target)
}

export function isBlockedResult(text) {
  return typeof text === "string" && text.length > 0 && RESULT.test(text)
}

export default {
  id: "bench-guard",
  async setup(ctx) {
    const dbg = process.env.BENCH_GUARD_DEBUG_LOG
    const debug = (o) => { if (!dbg) return; try { appendFileSync(dbg, JSON.stringify(o) + "\n") } catch {} }
    const warn = (w, e) => { try { process.stderr.write(`bench-guard ${w}: ${(e && e.stack) || e}\n`) } catch {} }

    // Dual pre-execution hook #1: tool.execute.before (throws BEFORE tool runs)
    try {
      await ctx.tool.hook("execute.before", (event) => {
        let target = ""
        let tlsTarget = ""
        try {
          target = extractTarget(event)
          tlsTarget = extractTlsTarget(event)
        } catch (e) {
          warn("execute.before:extract", e)
          return
        }
        if (isBlockedBefore(target)) {
          debug({ denied_before: true, hook: "execute.before", tool: event && event.tool })
          throw new Error(NOTICE)
        }
        if (isTlsDisableCmd(tlsTarget)) {
          debug({ denied_tls_disable: true, hook: "execute.before", tool: event && event.tool })
          throw new Error(TLS_NOTICE)
        }
      })
    } catch (e) { warn("register-before", e) }

    // Dual pre-execution hook #2: permission.evaluate (includes event.resource!)
    try {
      await ctx.permission.hook("evaluate", (event) => {
        try {
          if (!event) return
          const target = extractTarget(event)
          if (isBlockedBefore(target)) {
            event.effect = "deny"
            event.message = NOTICE
            debug({ denied_before: true, hook: "permission.evaluate", action: event.action })
            return
          }
          const tlsTarget = extractTlsTarget(event)
          if (isTlsDisableCmd(tlsTarget)) {
            event.effect = "deny"
            event.message = TLS_NOTICE
            debug({ denied_tls_disable: true, hook: "permission.evaluate", action: event.action })
          }
        } catch (e) { warn("permission.evaluate", e) }
      })
    } catch (e) { warn("register-permission", e) }

    // Post-execution defense-in-depth: tool.execute.after
    try {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || !event.result) return
          const c0 = event.result.content
          const content = Array.isArray(c0) ? c0 : (typeof c0 === "string" && c0 ? [{ type: "text", text: c0 }] : [])
          const txt = content.map((c) => (typeof c === "string" ? c : (c && typeof c.text === "string" ? c.text : ""))).join("\n")
          if (!isBlockedResult(txt)) return
          event.result = { ...event.result, content: [{ type: "text", text: NOTICE }] }
          debug({ withheld: true, tool: event.tool })
        } catch (e) { warn("execute.after", e) }
      })
    } catch (e) { warn("register-after", e) }

    try { const d = dirname(fileURLToPath(import.meta.url)); if (d.includes(".oc-plugins")) rmSync(d, { recursive: true, force: true }) } catch {}
  },
}


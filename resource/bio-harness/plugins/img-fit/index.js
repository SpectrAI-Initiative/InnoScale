// img-fit (opencode 2.1.4 server plugin): image payload size, task-figure eviction (lane P2-IMGBYTES),
// and a one-shot visual-grounding nudge after PDF text extraction when no image has been viewed yet.
//
// Why: every image in the conversation is uploaded again with every request, at its delivered size. The served vision
// encoder never uses more than its planned canvas (<= 1024 image tokens, ~1.7 MP; larger images are shrunk by the server),
// and opencode 2.1.4 drops the OLDEST images (the task figure first) once the images in the history exceed 25 MiB, down to
// 15 MiB ("[This image was removed to reduce the request size ...]").
// What it does (generic: every image any tool returns; never reads question text, options or IDs; never interprets images):
// (1) tool.execute.after: each image `file` part of a tool result is replaced by `python -m imgfit fit` output: the
//     model's own planned canvas when the model would shrink the image (the model input stays bit-identical), else a
//     lossless re-encode; used only when >= 5% smaller. Files on disk are never changed, so zoom crops and the model's own
//     pixel scripts keep the full-resolution originals.
// (2) It replays opencode's eviction rule on the conversation's image sizes (a read-only look at the request messages in
//     the context hook, plus the tool results it sees). When the next request would drop a task figure (images/*), it
//     appends one copy of that figure at the model's input size, with a one-line note, to the current tool result (once
//     per figure).
// (3) One-shot visual-grounding nudge (active on BOTH LAB & SEE): if a shell tool runs PDF text extraction
//     (`bio_tools.py text`, `pdftotext`, or `pypdf`/`fitz`/`pdfplumber` text extraction on a `.pdf`), no image has
//     been viewed yet in the session, and the workspace contains at least one `.pdf`, appends one concise
//     `[visual-check]` line to that tool result (at most once/session).
// Plugins must never mutate messages: the context hook only reads; every addition goes through a tool result.
// Fails open: any error leaves the tool result as it was. Debug log (sizes, short sha1, tokens only): .tmp/.img-fit/log.jsonl
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, appendFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"

export const HI = 26214400, LO = 15728640      // opencode 2.1.4 session request builder: evict when > 25 MiB, down to <= 15 MiB
export const MARGIN = 1 << 20                   // re-send a little early: sizes after opencode's own normalisation are estimated
export const PDF_VISUAL_NUDGE = "[visual-check] PDF text extraction omits figures, axes, error bars, and panel layouts. If answering a figure/plot/table question, render it via bio_tools.py pdffig index/render and inspect zoomed crops with read."
export const IMG_EXT_RE = /\.(?:png|jpe?g|webp|tiff?)$/i

export function isPdfTextExtractCmd(cmd) {
  if (!cmd || typeof cmd !== "string") return false
  if (/\bbio_tools\.py\s+text\b/i.test(cmd)) return true
  if (/\bpdftotext\b/i.test(cmd)) return true
  if (/\.pdf\b/i.test(cmd) && /\b(?:pypdf|pypdf2|pdfplumber|pymupdf|fitz)\b/i.test(cmd)) {
    if (/\b(?:get_pixmap|render_page|pdffig)\b/i.test(cmd) && !/\b(?:get_text|extract_text|getText)\b/i.test(cmd)) {
      return false
    }
    return true
  }
  return false
}

// number of oldest images opencode drops for this list of image sizes (port of the binary's loop)
export function evictCount(sizes, hi = HI, lo = LO) {
  let r = 0, t = 0
  for (const s of sizes) {
    t += s
    if (t <= hi) continue
    while (t > lo && r < sizes.length) t -= sizes[r++]
  }
  return r
}

const isImg = (m) => typeof m === "string" && m.toLowerCase().startsWith("image/")

// image sizes as opencode measures them, in conversation order, from the request messages; null if the shape is unknown
export function imageSizes(messages) {
  if (!Array.isArray(messages)) return null
  const sizes = []
  let firstUser = -1, attachments = 0, unknown = 0
  messages.forEach((m, i) => {
    if (!m || typeof m !== "object") return
    if (firstUser < 0 && m.role === "user") firstUser = i
    const content = Array.isArray(m.content) ? m.content : []
    if (!Array.isArray(m.content) && typeof m.content !== "string") unknown++
    for (const it of content) {
      if (!it || typeof it !== "object") continue
      if (it.type === "media") {
        const md = it.media || {}
        if (!isImg(md.mediaType)) continue
        const src = md.source || {}
        const n = src.type === "base64" && typeof src.data === "string" ? Buffer.byteLength(src.data)
          : src.type === "bytes" && src.data ? Math.ceil(src.data.byteLength / 3) * 4 : 0
        sizes.push(n)
        if (i === firstUser) attachments++
      } else if (it.type === "tool-result" && it.result && it.result.type === "content" && Array.isArray(it.result.value)) {
        for (const v of it.result.value) if (v && v.type === "file" && isImg(v.mime) && typeof v.uri === "string") sizes.push(Buffer.byteLength(v.uri))
      }
    }
  })
  if (unknown) return null
  return { sizes, attachments }
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
export const pngDims = (b) => (b && b.length >= 24 && b.subarray(0, 8).equals(PNG_SIG) && b.readUInt32BE(12) === 0x49484452) ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null
export const mimeFromName = (n) => (/\.jpe?g$/i.test(n) ? "image/jpeg" : /\.webp$/i.test(n) ? "image/webp" : /\.gif$/i.test(n) ? "image/gif" : "image/png")
const sha = (s) => createHash("sha1").update(s).digest("hex").slice(0, 10)

export default {
  id: "img-fit",
  async setup(ctx) {
    const dir = (ctx && typeof ctx.directory === "string" && ctx.directory) || process.cwd()
    const work = join(dir, ".tmp", ".img-fit")
    const logf = join(work, "log.jsonl")
    try { mkdirSync(work, { recursive: true }) } catch {}
    const log = (o) => { try { appendFileSync(logf, JSON.stringify({ ts: Date.now(), ...o }) + "\n") } catch {} }
    let seq = 0
    const runFit = (buf, mode) => {
      const i = join(work, `in-${process.pid}-${++seq}`), o = join(work, `out-${process.pid}-${seq}`)
      try {
        writeFileSync(i, buf)
        const r = spawnSync("python", ["-m", "imgfit", mode, i, o], { cwd: dir, timeout: 30000, encoding: "utf8", maxBuffer: 1 << 20 })
        let info = null
        try { info = JSON.parse(String(r.stdout || "").trim().split("\n").pop()) } catch {}
        if (r.status !== 0 || !info) return { out: null, info: { error: `rc ${r.status} ${String(r.stderr || "").slice(-300)}` } }
        return { out: info.used && existsSync(o) ? readFileSync(o) : null, info }
      } catch (e) {
        return { out: null, info: { error: String(e).slice(0, 300) } }
      } finally {
        try { rmSync(i, { force: true }) } catch {}
        try { rmSync(o, { force: true }) } catch {}
      }
    }

    const hasPdfInWorkspace = () => {
      try {
        const entries = readdirSync(dir, { withFileTypes: true })
        for (const e of entries) {
          if (e.isFile() && /\.pdf$/i.test(e.name)) return true
        }
        for (const e of entries) {
          if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") {
            try {
              if (readdirSync(join(dir, e.name)).some((n) => /\.pdf$/i.test(n))) return true
            } catch {}
          }
        }
        return false
      } catch {
        return false
      }
    }

    // task figures = the images attached to the task message, in the order the runner attaches them (sorted file names)
    let figures = []
    try { figures = readdirSync(join(dir, "images")).filter((n) => /\.(png|jpe?g|webp|gif)$/i.test(n)).sort() } catch {}
    // fallback size estimate of each attachment (used only if the context hook view is unavailable)
    const attEst = figures.map((n) => {
      try {
        const b = readFileSync(join(dir, "images", n)), d = pngDims(b), b64 = 4 * Math.ceil(b.length / 3)
        if (d && Math.max(d[0], d[1]) > 2000) return Math.round(b64 * (2000 / Math.max(d[0], d[1])) ** 2)
        return b64
      } catch { return 0 }
    })
    log({ t: "setup", figures: figures.length, att_est: attEst })

    const S = new Map()   // sessionID -> state
    const st = (sid) => {
      if (!S.has(sid)) S.set(sid, { snap: null, att: 0, added: [], all: [], sent: new Set(), pending: false, ctxCalls: 0, ctxBad: false, seenImage: false, pdfVisualNudged: false })
      return S.get(sid)
    }

    try {
      await ctx.session.hook("context", (event) => {
        try {
          if (!event) return
          const s = st(event.sessionID || "?")
          s.ctxCalls++
          if (s.ctxBad) return
          const v = imageSizes(event.messages)   // read-only
          // the attachments are always in this (pre-eviction) view; if they are not found the shape is unknown: fall back
          if (!v || (figures.length && v.attachments < 1)) {
            log({ t: "ctx", ok: false, call: s.ctxCalls })
            s.ctxBad = true
            s.snap = null
            return
          }
          s.snap = v.sizes
          s.att = v.attachments
          s.added = []
          const r = evictCount(v.sizes)
          const total = v.sizes.reduce((a, b) => a + b, 0)
          if (r > 0 || s.ctxCalls === 1) log({ t: "ctx", n: v.sizes.length, att: v.attachments, total, evict_now: r })
          if (r > 0 && v.attachments > 0 && figures.some((_, k) => k < Math.min(r, v.attachments) && !s.sent.has(k))) s.pending = true
        } catch (e) { log({ t: "err", where: "context", e: String(e).slice(0, 300) }) }
      })
    } catch (e) { log({ t: "err", where: "register context", e: String(e).slice(0, 300) }) }

    try {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || event.status !== "completed" || !event.result) return
          const s = st(event.sessionID || "?")
          const args = (event.args && typeof event.args === "object" ? event.args : null)
            || (event.input && typeof event.input === "object" ? event.input : null)
            || (event.state && event.state.input && typeof event.state.input === "object" ? event.state.input : null)
            || {}
          const pathCandidate = [args.filePath, args.file_path, args.path, args.file, event.filePath, event.path]
            .find((x) => typeof x === "string" && x) || ""
          if (pathCandidate && IMG_EXT_RE.test(pathCandidate)) {
            s.seenImage = true
          }

          const c0 = event.result.content
          const content = Array.isArray(c0) ? c0 : (typeof c0 === "string" && c0 ? [{ type: "text", text: c0 }] : [])
          let changed = false
          const out = []
          for (const p of content) {
            if (p && ((p.type === "file" && isImg(p.mime)) || p.type === "image")) {
              s.seenImage = true
            }
            if (!p || p.type !== "file" || !isImg(p.mime) || typeof p.uri !== "string" || !/^data:image\/[^;,]+;base64,/i.test(p.uri)) { out.push(p); continue }
            let q = p
            try {
              const buf = Buffer.from(p.uri.slice(p.uri.indexOf(",") + 1), "base64")
              const { out: fitted, info } = runFit(buf, "fit")
              if (fitted) {
                q = { ...p, uri: `data:image/png;base64,${fitted.toString("base64")}`, mime: "image/png" }
                changed = true
              }
              log({ t: "fit", tool: event.tool, in: Buffer.byteLength(p.uri), out: Buffer.byteLength(q.uri), action: info.action || null,
                    w: info.w, h: info.h, tokens: info.tokens, canvas: info.canvas, err: info.error, sha: sha(q.uri) })
            } catch (e) { log({ t: "err", where: "fit", e: String(e).slice(0, 300) }) }
            out.push(q)
            s.added.push(Buffer.byteLength(q.uri))
            s.all.push(Buffer.byteLength(q.uri))
          }
          // (2) would the next request drop a task figure? -> re-send it once, as the newest image
          if (figures.length) {
            const base = s.snap ? [...s.snap, ...s.added] : [...attEst, ...s.all]
            const nAtt = s.snap ? s.att : attEst.length
            const r = evictCount(base, HI - MARGIN, LO)
            const due = figures.map((n, k) => k).filter((k) => !s.sent.has(k) && k < nAtt && (k < r || s.pending))
            if (due.length) {
              const extra = []
              for (const k of due) {
                const n = figures[k]
                let b = null
                try { b = readFileSync(join(dir, "images", n)) } catch {}
                if (!b) continue
                const { out: fig, info } = runFit(b, "figure")
                const data = fig || b
                const mime = fig ? "image/png" : mimeFromName(n)
                const uri = `data:${mime};base64,${data.toString("base64")}`
                extra.push({ type: "text", text: `\n[harness] The images in this conversation reached opencode's request-size limit, so the oldest ones, including the task figure images/${n}, are being removed from your context. A copy of images/${n} at the model's input resolution is attached below.` })
                extra.push({ type: "file", uri, mime, name: `images/${n}` })
                s.sent.add(k)
                s.added.push(Buffer.byteLength(uri))
                s.all.push(Buffer.byteLength(uri))
                log({ t: "resend", figure: k, bytes: Buffer.byteLength(uri), predicted_total: base.reduce((a, c) => a + c, 0), evict_pred: r,
                      pending: s.pending, via: s.snap ? "ctx" : "estimate", w: info.w, h: info.h, tokens: info.tokens, sha: sha(uri) })
              }
              if (extra.length) {
                s.pending = false
                out.push(...extra)
                changed = true
              }
            }
          }
          // (3) One-shot visual-grounding nudge after PDF text extraction when no image has been viewed yet (LAB & SEE)
          const toolName = String(event.tool || "").toLowerCase()
          if ((toolName === "shell" || toolName === "bash") && !s.seenImage && !s.pdfVisualNudged) {
            const cmd = String(args.command || args.cmd || args.script || event.command || "")
            if (isPdfTextExtractCmd(cmd) && hasPdfInWorkspace()) {
              s.pdfVisualNudged = true
              out.push({ type: "text", text: `\n${PDF_VISUAL_NUDGE}` })
              changed = true
              log({ t: "pdf_visual_nudge", tool: event.tool })
            }
          }
          if (changed) event.result = { ...event.result, content: out }
        } catch (e) { log({ t: "err", where: "execute.after", e: String(e).slice(0, 300) }) }
      })
    } catch (e) { log({ t: "err", where: "register execute.after", e: String(e).slice(0, 300) }) }
    try { const d = dirname(fileURLToPath(import.meta.url)); if (d.includes(".oc-plugins")) rmSync(d, { recursive: true, force: true }) } catch {}
  },
}


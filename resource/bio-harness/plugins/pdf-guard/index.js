// pdf-guard (opencode 2.1.4 server plugin): prevents native `read` calls on .pdf files,
// which return raw base64 PDF blobs over the SSE bus and crash the session with SseEventTooLarge.
// Redirects cleanly to shell PDF tools (bio_tools.py text / pdffig / table). Generic; fails open.
import { rmSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

export function extractReadPath(event) {
  if (!event || typeof event !== "object") return ""
  const candidates = [
    event.args && event.args.filePath,
    event.args && event.args.path,
    event.args && event.args.file,
    event.input && event.input.filePath,
    event.input && event.input.path,
    event.input && event.input.file,
    event.filePath,
    event.path,
    event.pattern,
    event.resource,
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim()
  }
  return ""
}

export function isPdfPath(p) {
  return typeof p === "string" && /\.pdf(?:[?#].*)?$/i.test(p.trim())
}

export function pdfRedirectMessage(p) {
  return `[pdf-guard] Do not call native 'read' directly on PDF file "${p}" (raw base64 PDF payloads can exceed the SSE event limit and crash the session). Use shell tools instead: \`python bio_tools.py text "${p}" --grep "<pattern>"|--all\`, \`python bio_tools.py pdffig index "${p}"\` and \`python bio_tools.py pdffig render "${p}" --dpi 300\` (then call 'read' on the rendered PNG), or \`python bio_tools.py table "${p}"\`.`
}

export default {
  id: "pdf-guard",
  async setup(ctx) {
    const warn = (w, e) => { try { process.stderr.write(`pdf-guard ${w}: ${(e && e.stack) || e}\n`) } catch {} }
    try {
      await ctx.tool.hook("execute.before", (event) => {
        if (!event || event.tool !== "read") return
        const p = extractReadPath(event)
        if (isPdfPath(p)) {
          throw new Error(pdfRedirectMessage(p))
        }
      })
    } catch (e) { warn("register-execute-before", e) }
    try {
      await ctx.permission.hook("evaluate", (event) => {
        try {
          if (!event || event.action !== "read") return
          const p = extractReadPath(event)
          if (isPdfPath(p)) {
            event.effect = "deny"
            event.message = pdfRedirectMessage(p)
          }
        } catch (e) { warn("permission.evaluate", e) }
      })
    } catch (e) { warn("register-permission", e) }
    try { const d = dirname(fileURLToPath(import.meta.url)); if (d.includes(".oc-plugins")) rmSync(d, { recursive: true, force: true }) } catch {}
  },
}

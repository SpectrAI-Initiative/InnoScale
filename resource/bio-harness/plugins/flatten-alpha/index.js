// flatten-alpha v60 (opencode 2.1.4 server plugin): image ingestion fix. A figure PNG with a transparent background
// (8-bit RGBA, 8-bit grey+alpha, or 1/2/4/8-bit indexed palette PLTE+tRNS, >= 1% of pixels not opaque) is composited
// onto white, in place, when the session starts. Image viewers and model image inputs that drop the alpha channel render
// transparent pixels as black (their stored colour), which hides black text, lane labels and table rows drawn on the
// transparent area. Pure Node (zlib), no image content is read beyond pixels; fails open (any error leaves the file
// unchanged); removes its own source from the workspace after setup. Generic: applies to every task image, never reads
// question text or IDs.
import { readFileSync, writeFileSync, readdirSync, rmSync, renameSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import zlib from "node:zlib"

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return t })()
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

// returns {png, frac} for a PNG worth flattening, else null
export function flattenPng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(SIG)) return null
  let p = 8, ihdr = null, plte = null, trns = null
  const idat = []
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString("ascii", p + 4, p + 8)
    const data = buf.subarray(p + 8, p + 8 + len)
    if (type === "IHDR") ihdr = data
    else if (type === "PLTE") plte = data
    else if (type === "tRNS") trns = data
    else if (type === "IDAT") idat.push(data)
    else if (type === "IEND") break
    p += 12 + len
  }
  if (!ihdr || ihdr.length < 13 || !idat.length) return null
  const w = ihdr.readUInt32BE(0), h = ihdr.readUInt32BE(4), depth = ihdr[8], ctype = ihdr[9], interlace = ihdr[12]
  if (w === 0 || h === 0 || interlace > 1 || w * h > 60e6) return null
  if (ctype === 6 || ctype === 4) {
    if (depth !== 8) return null
  } else if (ctype === 3) {
    if (depth !== 1 && depth !== 2 && depth !== 4 && depth !== 8) return null
    if (!plte || plte.length < 3 || plte.length % 3 !== 0) return null
    if (!trns || trns.length === 0) return null // opaque indexed PNG
  } else {
    return null
  }

  const ch = (ctype === 6 || ctype === 3) ? 4 : 2
  const stride = w * ch
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const px = Buffer.alloc(h * stride)
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]]
  let off = 0

  if (ctype === 3) {
    const bpp = 1
    const mask = (1 << depth) - 1
    for (const [xs, ys, dx, dy] of passes) {
      const pw = Math.ceil((w - xs) / dx), ph = Math.ceil((h - ys) / dy)
      if (pw <= 0 || ph <= 0) continue
      const ps = Math.ceil((pw * depth) / 8)
      if (raw.length < off + ph * (ps + 1)) return null
      let prev = Buffer.alloc(ps)
      for (let y = 0; y < ph; y++) {
        const f = raw[off], o = off + 1, out = Buffer.alloc(ps)
        for (let i = 0; i < ps; i++) {
          const a = i >= bpp ? out[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
          let v = raw[o + i]
          if (f === 1) v += a
          else if (f === 2) v += b
          else if (f === 3) v += (a + b) >> 1
          else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
          else if (f !== 0) return null
          out[i] = v & 255
        }
        const Y = ys + y * dy
        for (let x = 0; x < pw; x++) {
          const idx = depth === 8 ? out[x] : (out[(x * depth) >> 3] >> (8 - depth - ((x * depth) & 7))) & mask
          const pi = idx * 3
          if (pi + 2 >= plte.length) return null
          const di = Y * stride + (xs + x * dx) * 4
          px[di] = plte[pi]
          px[di + 1] = plte[pi + 1]
          px[di + 2] = plte[pi + 2]
          px[di + 3] = idx < trns.length ? trns[idx] : 255
        }
        prev = out
        off += ps + 1
      }
    }
  } else {
    for (const [xs, ys, dx, dy] of passes) {
      const pw = Math.ceil((w - xs) / dx), ph = Math.ceil((h - ys) / dy)
      if (pw <= 0 || ph <= 0) continue
      const ps = pw * ch
      if (raw.length < off + ph * (ps + 1)) return null
      let prev = Buffer.alloc(ps)
      for (let y = 0; y < ph; y++) {
        const f = raw[off], o = off + 1, out = Buffer.alloc(ps)
        for (let i = 0; i < ps; i++) {
          const a = i >= ch ? out[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0
          let v = raw[o + i]
          if (f === 1) v += a
          else if (f === 2) v += b
          else if (f === 3) v += (a + b) >> 1
          else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
          else if (f !== 0) return null
          out[i] = v & 255
        }
        const Y = ys + y * dy
        for (let x = 0; x < pw; x++) out.copy(px, Y * stride + (xs + x * dx) * ch, x * ch, x * ch + ch)
        prev = out
        off += ps + 1
      }
    }
  }

  let t = 0
  for (let i = ch - 1; i < px.length; i += ch) if (px[i] < 250) t++
  const frac = t / (w * h)
  if (frac < 0.01) return null
  const och = ch - 1, ostride = w * och
  const o2 = Buffer.alloc(h * (ostride + 1))
  for (let y = 0; y < h; y++) {
    const ro = y * (ostride + 1)
    o2[ro] = 0
    for (let x = 0; x < w; x++) {
      const si = y * stride + x * ch, al = px[si + ch - 1]
      for (let k = 0; k < och; k++) o2[ro + 1 + x * och + k] = Math.round((px[si + k] * al + 255 * (255 - al)) / 255)
    }
  }
  const nh = Buffer.from(ihdr)
  nh[8] = 8
  nh[9] = (ctype === 6 || ctype === 3) ? 2 : 0
  nh[12] = 0
  return { png: Buffer.concat([SIG, chunk("IHDR", nh), chunk("IDAT", zlib.deflateSync(o2, { level: 6 })), chunk("IEND", Buffer.alloc(0))]), frac }
}


// Exact DeepSeek-V4.1 vision plan (14px patch, 3x3 merge, max 1024 tokens, min 295936 px)
function visionPlan(w, h) {
  const VP = 14, VD = 3, VMAX = 1024, VMIN = 295936
  let rw = w, rh = h
  if (w * h > 0 && w * h < VMIN) {
    const r = Math.sqrt(VMIN / (w * h))
    rw = Math.floor(w * r); rh = Math.floor(h * r)
  }
  let bw = Math.ceil(rw / VP) * VP, bh = Math.ceil(rh / VP) * VP
  const grid = (hh, ww) => [Math.ceil(Math.floor(hh / VP) / VD), Math.ceil(Math.floor(ww / VP) / VD)]
  let [nh, nw] = grid(bh, bw)
  let shrunk = false
  if (nh * (nw + 1) + 2 > VMAX) {
    shrunk = true
    const r = rh / rw
    const mw = Math.sqrt((VMAX - 2) / r + 0.25) - 0.5
    const mh = mw * r
    const cell = VP * VD
    if (mw < 1.0) { bh = Math.floor((VMAX - 2) / 2) * cell; bw = cell }
    else if (mh < 1.0) { bh = cell; bw = (VMAX - 3) * cell }
    else {
      const beta = Math.min(Math.floor(mw) * cell / rw, Math.floor(mh) * cell / rh)
      bh = Math.floor(rh * beta / VP) * VP; bw = Math.floor(rw * beta / VP) * VP
    }
    ;[nh, nw] = grid(bh, bw)
  }
  const scale = Math.min(bw / Math.max(1, w), bh / Math.max(1, h))
  return { bw, bh, shrunk, scale }
}

export function imgDims(buf) {
  if (!buf || buf.length < 11) return null
  // PNG
  if (buf.length >= 24 && buf.subarray(0, 8).equals(SIG) && buf.subarray(12, 16).toString("ascii") === "IHDR") {
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20)
    return w > 0 && h > 0 ? [w, h] : null
  }
  // JPEG SOF0/SOF1/SOF2
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 1 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      while (i + 1 < buf.length && buf[i + 1] === 0xff) i++
      if (i + 1 >= buf.length) break
      const m = buf[i + 1]
      if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += 2; continue }
      if (m === 0xd9 || m === 0xda) break
      if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
        if (i + 8 >= buf.length) break
        const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7)
        return w > 0 && h > 0 ? [w, h] : null
      }
      if (i + 3 >= buf.length) break
      const len = buf.readUInt16BE(i + 2)
      if (len < 2) break
      i += 2 + len
    }
  }
  return null
}

export default {
  id: "flatten-alpha",
  async setup(ctx) {
    const log = (s) => { try { process.stderr.write(`flatten-alpha: ${s}\n`) } catch {} }
    const done = []
    const metas = []
    let anyShrunk = false
    try {
      const dir = join(process.cwd(), "images")
      let names = []
      try { names = readdirSync(dir) } catch { names = [] }
      for (const n of names.sort()) {
        if (!/\.(png|jpe?g)$/i.test(n)) continue
        try {
          const f = join(dir, n)
          let raw = readFileSync(f)
          if (/\.png$/i.test(n)) {
            const r = flattenPng(raw)
            if (r) {
              const tmp = join(dir, `.${n}.flatten-tmp`)
              writeFileSync(tmp, r.png)
              renameSync(tmp, f)
              raw = r.png
              done.push(`images/${n} (${Math.round(100 * r.frac)}% of its pixels)`)
              log(`${n}: ${(100 * r.frac).toFixed(0)}% transparent pixels composited onto white`)
            }
          }
          const d = imgDims(raw)
          if (d) {
            const [w, h] = d
            const p = visionPlan(w, h)
            if (p.shrunk && p.scale < 0.95) {
              anyShrunk = true
              metas.push(`images/${n}: ${w}x${h} px (overview downscaled to ${p.scale.toFixed(2)}x by vision budget)`)
            } else {
              metas.push(`images/${n}: ${w}x${h} px (native)`)
            }
          }
        } catch (e) { log(`${n}: left unchanged (${e})`) }
      }
    } catch (e) { log(`setup: ${e}`) }
    const parts = []
    if (metas.length) {
      let line = `[images] ${metas.join("; ")}.`
      if (anyShrunk) {
        line += " Zoom relevant panels at full resolution with `python bio_tools.py zoom <image> --box x0,y0,x1,y1` (pixel or 0-1 fractional coords; add `--grid`, `--enhance`, `--channels`, or `--profile h|v`) or run `python bio_tools.py grid <image>` for panel boxes before reading small labels, error bars, significance marks, or faint bands."
      }
      parts.push(line)
    }
    if (done.length) {
      parts.push(`[images] ${done.join(", ")} had a transparent background. Image inputs that ignore transparency show those pixels black, which hides black text such as lane labels, condition rows and legends. The file has been composited onto a white background: read it again with the read tool to see every label before you judge the figure.`)
    }
    if (parts.length) {
      const note = "\n" + parts.join("\n")
      const noted = new Set()
      try {
        await ctx.tool.hook("execute.after", (event) => {
          try {
            if (!event || event.status !== "completed" || !event.result) return
            const sid = event.sessionID || "?"
            if (noted.has(sid)) return
            noted.add(sid)
            const c0 = event.result.content
            const content = Array.isArray(c0) ? c0 : (typeof c0 === "string" && c0 ? [{ type: "text", text: c0 }] : [])
            event.result = { ...event.result, content: [...content, { type: "text", text: note }] }
          } catch (e) { log(`execute.after: ${e}`) }
        })
      } catch (e) { log(`register: ${e}`) }
    }
    try { const d = dirname(fileURLToPath(import.meta.url)); if (d.includes(".oc-plugins")) rmSync(d, { recursive: true, force: true }) } catch {}
  },
}


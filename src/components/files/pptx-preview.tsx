"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import JSZip from "jszip";
import { Loader2, FileText, ChevronLeft, ChevronRight } from "lucide-react";
import { getFileName } from "@/lib/utils";

/**
 * PPTX 预览：直接读 OOXML 的形状坐标、填充色、字号与字体，在浏览器里按原版式还原，
 * 而不是只抽文字。渲染不依赖 LibreOffice，也不修改原文件。
 */

type TextRun = {
  text: string;
  size: number; // centipoints
  bold: boolean;
  italic: boolean;
  color?: string;
  font?: string;
};
type Para = { align: string; runs: TextRun[]; level: number };
type Shape = {
  x: number; y: number; w: number; h: number; // EMU
  fill?: string | null;
  line?: string | null;
  lineW: number;
  radius: number;
  paras: Para[];
  anchor: string;
  insets: [number, number, number, number];
  image?: string;
};
type Slide = { index: number; shapes: Shape[] };

const BASE_W = 1280; // 内部渲染画布的逻辑宽度

function child(el: Element | null, local: string): Element | null {
  if (!el) return null;
  for (const c of Array.from(el.children)) if (c.localName === local) return c;
  return null;
}
function children(el: Element | null, local: string): Element[] {
  if (!el) return [];
  return Array.from(el.children).filter((c) => c.localName === local);
}
function descendants(el: Element | null, local: string): Element[] {
  if (!el) return [];
  return Array.from(el.getElementsByTagName("*")).filter((e) => e.localName === local);
}
function num(v: string | null | undefined, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function parseTheme(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const scheme = descendants(doc.documentElement, "clrScheme")[0];
  if (!scheme) return out;
  for (const entry of Array.from(scheme.children)) {
    const srgb = child(entry, "srgbClr");
    const sys = child(entry, "sysClr");
    const val = srgb?.getAttribute("val") || sys?.getAttribute("lastClr");
    if (val) out[entry.localName] = `#${val}`;
  }
  return out;
}
function colorOf(fillEl: Element | null, theme: Record<string, string>): string | null {
  if (!fillEl) return null;
  const srgb = child(fillEl, "srgbClr");
  if (srgb?.getAttribute("val")) return `#${srgb.getAttribute("val")}`;
  const scheme = child(fillEl, "schemeClr");
  if (scheme) {
    const key = scheme.getAttribute("val") || "";
    if (theme[key]) return theme[key];
    // schemeClr 的 lumMod/lumOff 等变换不做精确模拟，返回基础色即可。
  }
  const sys = child(fillEl, "sysClr");
  if (sys?.getAttribute("lastClr")) return `#${sys.getAttribute("lastClr")}`;
  return null;
}
function resolveRelTargets(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  for (const rel of descendants(doc.documentElement, "Relationship")) {
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (id && target) out[id] = target;
  }
  return out;
}
function normalizeZipPath(base: string, target: string): string {
  if (/^https?:/i.test(target) || target.startsWith("/")) return target;
  const parts = base.split("/").filter(Boolean);
  parts.pop();
  for (const seg of target.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}
function parseText(txBody: Element | null, theme: Record<string, string>) {
  const bodyPr = child(txBody, "bodyPr");
  const insets: [number, number, number, number] = [
    num(bodyPr?.getAttribute("lIns"), 91440),
    num(bodyPr?.getAttribute("tIns"), 45720),
    num(bodyPr?.getAttribute("rIns"), 91440),
    num(bodyPr?.getAttribute("bIns"), 45720),
  ];
  const anchor = bodyPr?.getAttribute("anchor") || "t";
  const paras: Para[] = children(txBody, "p").map((p) => {
    const pPr = child(p, "pPr");
    const align = pPr?.getAttribute("algn") || "l";
    const level = num(pPr?.getAttribute("lvl"), 0);
    const runs: TextRun[] = [];
    for (const node of Array.from(p.children)) {
      if (node.localName !== "r" && node.localName !== "fld") continue;
      const rPr = child(node, "rPr");
      const size = num(rPr?.getAttribute("sz"), 1800);
      const bold = rPr?.getAttribute("b") === "1";
      const italic = rPr?.getAttribute("i") === "1";
      const color = colorOf(child(rPr, "solidFill"), theme) ?? undefined;
      const font = child(rPr, "latin")?.getAttribute("typeface") || undefined;
      const text = child(node, "t")?.textContent ?? "";
      runs.push({ text, size, bold, italic, color, font });
    }
    if (runs.length === 0) runs.push({ text: "", size: 1800, bold: false, italic: false });
    return { align, runs, level };
  });
  return { paras, anchor, insets };
}

async function parseSlide(
  xml: string,
  rels: Record<string, string>,
  zip: JSZip,
  theme: Record<string, string>,
): Promise<Shape[]> {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const spTree = descendants(doc.documentElement, "spTree")[0];
  const out: Shape[] = [];
  if (!spTree) return out;

  for (const node of Array.from(spTree.children)) {
    if (node.localName !== "sp" && node.localName !== "pic" && node.localName !== "graphicFrame") continue;
    const spPr = child(node, "spPr") || child(node, "xfrm");
    const xfrm = child(spPr, "xfrm") || child(child(node, "grpSpPr"), "xfrm");
    const off = child(xfrm, "off");
    const ext = child(xfrm, "ext");
    if (!off || !ext) continue;
    const x = num(off.getAttribute("x"));
    const y = num(off.getAttribute("y"));
    const w = num(ext.getAttribute("cx"));
    const h = num(ext.getAttribute("cy"));
    if (w <= 0 || h <= 0) continue;

    let image: string | undefined;
    if (node.localName === "pic") {
      const blip = descendants(node, "blip")[0];
      const rid =
        blip?.getAttribute("r:embed") ||
        blip?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "embed");
      const target = rid ? rels[rid] : undefined;
      if (target && !/^https?:/i.test(target)) {
        const mediaPath = normalizeZipPath("ppt/slides/slide.xml", target);
        const media = zip.file(mediaPath);
        if (media) {
          try {
            const b64 = await media.async("base64");
            const mime = mediaPath.toLowerCase().endsWith(".png") ? "image/png"
              : mediaPath.toLowerCase().endsWith(".jpg") || mediaPath.toLowerCase().endsWith(".jpeg") ? "image/jpeg"
                : mediaPath.toLowerCase().endsWith(".gif") ? "image/gif" : "image/png";
            image = `data:${mime};base64,${b64}`;
          } catch { /* 图片损坏则跳过 */ }
        }
      }
    }

    const prst = child(child(spPr, "prstGeom"), "prstGeom")?.getAttribute("prst")
      || child(spPr, "prstGeom")?.getAttribute("prst") || "rect";
    const radius = prst === "roundRect" ? Math.min(w, h) * 0.08 : prst === "ellipse" ? Math.min(w, h) / 2 : 0;
    const solid = child(spPr, "solidFill");
    const fill = solid ? colorOf(solid, theme) : child(spPr, "noFill") ? null : undefined;
    const ln = child(spPr, "ln");
    const line = ln ? (child(ln, "noFill") ? null : colorOf(child(ln, "solidFill"), theme)) : undefined;
    const lineW = num(ln?.getAttribute("w"), 12700);
    const text = parseText(child(node, "txBody"), theme);
    out.push({
      x, y, w, h, fill, line, lineW, radius,
      paras: text.paras, anchor: text.anchor, insets: text.insets, image,
    });
  }
  return out;
}

function SlideCanvas({
  slide, slideW, slideH, width,
}: {
  slide: Slide; slideW: number; slideH: number; width?: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [observed, setObserved] = useState(0);
  useEffect(() => {
    if (width || !wrapRef.current) return;
    const el = wrapRef.current;
    setObserved(el.clientWidth);
    const ro = new ResizeObserver((entries) => setObserved(entries[0]?.contentRect.width ?? 0));
    ro.observe(el);
    return () => ro.disconnect();
  }, [width]);
  const displayW = width || observed;
  const height = Math.round(BASE_W * slideH / slideW);
  const scale = displayW ? displayW / BASE_W : 0;
  const px = (emu: number) => (emu / slideW) * BASE_W;

  return (
    <div
      ref={wrapRef}
      className="relative overflow-hidden rounded-md bg-white shadow-sm"
      style={{ width: width ? `${width}px` : "100%", aspectRatio: `${slideW} / ${slideH}` }}
    >
      {scale > 0 && (
        <div
          className="absolute left-0 top-0"
          style={{
            width: BASE_W, height, transform: `scale(${scale})`, transformOrigin: "top left",
            backgroundColor: slide.shapes.find((s) => s.fill && s.w >= slideW * 0.9 && s.h >= slideH * 0.9)?.fill || "#ffffff",
          }}
        >
          {slide.shapes.map((s, i) => {
            const shapeStyle: React.CSSProperties = {
              position: "absolute",
              left: px(s.x), top: px(s.y), width: px(s.w), height: px(s.h),
              borderRadius: s.radius ? px(s.radius) : 0,
              background: s.image ? undefined : (s.fill === undefined ? "transparent" : s.fill || "transparent"),
              border: s.line ? `${Math.max(1, px(s.lineW))}px solid ${s.line}` : undefined,
              boxSizing: "border-box",
              overflow: "hidden",
            };
            const justify = s.anchor === "ctr" ? "center" : s.anchor === "b" ? "flex-end" : "flex-start";
            return (
              <div key={i} style={shapeStyle}>
                {s.image ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={s.image} alt="" style={{ width: "100%", height: "100%", objectFit: "fill" }} />
                ) : (
                  <div
                    style={{
                      display: "flex", flexDirection: "column", justifyContent: justify,
                      width: "100%", height: "100%", boxSizing: "border-box",
                      padding: `${px(s.insets[1])}px ${px(s.insets[2])}px ${px(s.insets[3])}px ${px(s.insets[0])}px`,
                    }}
                  >
                    {s.paras.map((p, pi) => (
                      <div
                        key={pi}
                        style={{
                          textAlign: p.align === "ctr" ? "center" : p.align === "r" ? "right" : "left",
                          marginLeft: p.level ? px(457200 * p.level) : 0,
                          whiteSpace: "pre-wrap", wordBreak: "break-word",
                        }}
                      >
                        {p.runs.map((r, ri) => (
                          <span
                            key={ri}
                            style={{
                              fontSize: (r.size / 100) * (BASE_W / (slideW / 914400) / 72),
                              fontWeight: r.bold ? 700 : 400,
                              fontStyle: r.italic ? "italic" : "normal",
                              color: r.color || "#222222",
                              fontFamily: r.font || "Microsoft YaHei, PingFang SC, sans-serif",
                              lineHeight: 1.2,
                            }}
                          >{r.text}</span>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function PptxPreview({ filePath }: { filePath: string }) {
  const [slides, setSlides] = useState<Slide[]>([]);
  const [slideSize, setSlideSize] = useState({ w: 12192000, h: 6858000 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState(0);
  const title = useMemo(() => getFileName(filePath), [filePath]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSlides([]);
    setCurrent(0);
    void (async () => {
      try {
        const res = await fetch(`/api/files/raw?path=${encodeURIComponent(filePath)}`);
        if (!res.ok) throw new Error(`读取失败 (${res.status})`);
        const zip = await JSZip.loadAsync(await res.arrayBuffer());
        const themeXml = await zip.file("ppt/theme/theme1.xml")?.async("string");
        const theme = themeXml ? parseTheme(themeXml) : {};
        const presXml = await zip.file("ppt/presentation.xml")?.async("string");
        const sldSz = presXml
          ? descendants(new DOMParser().parseFromString(presXml, "application/xml").documentElement, "sldSz")[0]
          : null;
        const size = {
          w: num(sldSz?.getAttribute("cx"), 12192000),
          h: num(sldSz?.getAttribute("cy"), 6858000),
        };
        const slideFiles = Object.keys(zip.files)
          .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
          .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1] ?? 0) - Number(b.match(/slide(\d+)/)?.[1] ?? 0));
        if (slideFiles.length === 0) throw new Error("未找到幻灯片内容");

        const parsed: Slide[] = [];
        for (let i = 0; i < slideFiles.length; i++) {
          const relName = slideFiles[i].replace(/slides\/(slide\d+\.xml)$/, "slides/_rels/$1.rels");
          const relXml = await zip.file(relName)?.async("string");
          const rels = relXml ? resolveRelTargets(relXml) : {};
          const xml = await zip.file(slideFiles[i])!.async("string");
          parsed.push({ index: i + 1, shapes: await parseSlide(xml, rels, zip, theme) });
        }
        if (!cancelled) { setSlides(parsed); setSlideSize(size); }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [filePath]);

  const slide = slides[current];

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> 正在还原幻灯片版式…
      </div>
    );
  }
  if (error || !slide) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <FileText className="h-8 w-8" />
        <span>PPTX 解析失败：{error ?? "无内容"}</span>
        <a
          className="rounded-md border px-3 py-1.5 text-xs hover:bg-muted"
          href={`/api/files/raw?path=${encodeURIComponent(filePath)}`}
          download={title}
        >下载原文件</a>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b px-3 py-2 text-[11px] text-muted-foreground">
        <span>幻灯片预览 · 共 {slides.length} 页（按原版式还原）</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded px-1.5 py-1 hover:bg-muted disabled:opacity-40"
            disabled={current === 0}
            onClick={() => setCurrent((v) => Math.max(0, v - 1))}
            aria-label="上一页"
          ><ChevronLeft className="h-4 w-4" /></button>
          <span>{current + 1} / {slides.length}</span>
          <button
            type="button"
            className="rounded px-1.5 py-1 hover:bg-muted disabled:opacity-40"
            disabled={current === slides.length - 1}
            onClick={() => setCurrent((v) => Math.min(slides.length - 1, v + 1))}
            aria-label="下一页"
          ><ChevronRight className="h-4 w-4" /></button>
        </div>
      </div>
      <div className="flex-1 overflow-auto bg-[#f3f4f6] p-4">
        <div className="mx-auto w-full max-w-4xl">
          <SlideCanvas slide={slide} slideW={slideSize.w} slideH={slideSize.h} />
          <div className="mt-4 flex flex-wrap gap-2">
            {slides.map((s, i) => (
              <button
                key={s.index}
                type="button"
                onClick={() => setCurrent(i)}
                className={`rounded-md border p-0.5 transition-colors ${i === current ? "border-[#4f7cff] ring-1 ring-[#4f7cff]" : "border-transparent hover:border-[#cbd5e1]"}`}
                title={`第 ${s.index} 页`}
              >
                <SlideCanvas slide={s} slideW={slideSize.w} slideH={slideSize.h} width={84} />
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { X } from "lucide-react";

export interface GuideCardProps {
  step: number;
  total: number;
  title: string;
  description: string;
  /** 目标元素的 CSS 选择器；找不到时卡片居中显示 */
  selector: string;
  placement?: "bottom" | "top" | "left" | "right" | "region";
  /** placement="region" 时卡片以该视口比例点（0~1）为中心定位，高亮仍跟随 selector；与 selector 是否渲染无关 */
  cardAnchor?: { left: number; top: number };
  onNext: () => void;
  onSkip: () => void;
}

interface Rect { top: number; left: number; width: number; height: number }

/**
 * 小卡片式引导：高亮目标元素，在旁边浮出说明卡片。
 * 卡片用 position:fixed 定位，避免被父容器 overflow 裁剪。
 */
export function GuideCard({
  step, total, title, description, selector, placement = "bottom", cardAnchor, onNext, onSkip,
}: GuideCardProps) {
  const [rect, setRect] = useState<Rect | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const update = () => {
      const target = Array.from(document.querySelectorAll(selector)).find((element) => element.getClientRects().length > 0);
      if (!target) return;
      const b = target.getBoundingClientRect();
      setRect((prev) => {
        const next = { top: b.top, left: b.left, width: b.width, height: b.height };
        if (prev && prev.top === next.top && prev.left === next.left &&
            prev.width === next.width && prev.height === next.height) return prev;
        return next;
      });
    };
    update();
    const raf = window.requestAnimationFrame(update);
    const timer = window.setInterval(update, 200);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [selector]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onSkip();
      if (event.key === "Enter" || event.key === " ") onNext();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onNext, onSkip]);

  let style: CSSProperties = {
    top: "50%", left: "50%", transform: "translate(-50%, -50%)",
  };
  const cardW = 296, cardH = 176;
  const vw = window.innerWidth, vh = window.innerHeight;
  // region：卡片以视口比例点为中心定位，完全不依赖目标是否渲染。用于「中间对话框」
  // 这类目标在启动态尚未出现的步骤，避免卡片贴到左上或压住启动面板。
  if (placement === "region" && cardAnchor) {
    const left = vw * cardAnchor.left - cardW / 2;
    const top = vh * cardAnchor.top - cardH / 2;
    style = {
      top: Math.max(12, Math.min(top, vh - cardH - 12)),
      left: Math.max(12, Math.min(left, vw - cardW - 12)),
    };
  } else if (rect) {
    const gap = 14;
    let top = rect.top + rect.height + gap;
    let left = rect.left;
    if (placement === "top") top = rect.top - cardH - gap;
    if (placement === "right") { left = rect.left + rect.width + gap; top = rect.top - 30; }
    if (placement === "left") { left = rect.left - cardW - gap; top = rect.top - 30; }
    if (placement === "bottom" && rect.top + rect.height + gap + cardH > vh - 12) {
      top = rect.top - cardH - gap;
    }
    left = Math.max(12, Math.min(left, vw - cardW - 12));
    top = Math.max(12, Math.min(top, vh - cardH - 12));
    style = { top, left };
  }

  return (
    <>
      {rect && (
        <div
          className={`obg-spotlight${placement === "region" ? " obg-spotlight-region" : ""}`}
          style={{
            top: rect.top - 5, left: rect.left - 5,
            width: rect.width + 10, height: rect.height + 10,
          }}
        />
      )}
      <div className="obg-card" ref={cardRef} style={style} role="dialog" aria-label="新手引导">
        <div className="obg-head">
          <span className="obg-step">{step} / {total}</span>
          <button className="obg-close" type="button" onClick={onSkip} aria-label="跳过引导"><X size={14} /></button>
        </div>
        <h3 className="obg-title">{title}</h3>
        <p className="obg-desc">{description}</p>
        <div className="obg-actions">
          <button className="obg-skip" type="button" onClick={onSkip}>跳过</button>
          <button className="obg-next" type="button" onClick={onNext}>
            {step === total ? "开始使用" : "下一步"}
          </button>
        </div>
      </div>
    </>
  );
}

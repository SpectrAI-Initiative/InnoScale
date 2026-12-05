"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";

export interface GuideCardProps {
  step: number;
  total: number;
  title: string;
  description: string;
  /** 目标元素的 CSS 选择器；找不到时卡片居中显示 */
  selector: string;
  placement?: "bottom" | "top" | "left" | "right" | "region";
  /** placement="region" 时卡片落在视口比例位置（0~1），高亮仍跟随 selector */
  cardAnchor?: { left: number; top: number };
  onNext: () => void;
  onSkip: () => void;
}

interface Rect { top: number; left: number; width: number; height: number }

/**
 * 小卡片式引导：高亮目标元素，在旁边浮出说明卡片。
 * 卡片用 position:absolute 定位到 document.body，避免被父容器 overflow 裁剪。
 */
export function GuideCard({
  step, total, title, description, selector, placement = "bottom", cardAnchor, onNext, onSkip,
}: GuideCardProps) {
  const [rect, setRect] = useState<Rect | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const update = () => {
      const target = Array.from(document.querySelectorAll(selector)).find((element) => element.getClientRects().length > 0);
      if (!target) return; // 目标短暂卸载时保留上一次有效位置，避免卡片跳回屏幕中央
      const b = target.getBoundingClientRect();
      // 用视口坐标：卡片和 spotlight 都是 position:fixed
      setRect((prev) => {
        const next = { top: b.top, left: b.left, width: b.width, height: b.height };
        if (prev && prev.top === next.top && prev.left === next.left &&
            prev.width === next.width && prev.height === next.height) return prev;
        return next;
      });
    };
    // 立即测量 + 下一帧再测一次（目标可能延迟渲染）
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

  let style: React.CSSProperties = {
    top: "50%", left: "50%", transform: "translate(-50%, -50%)",
  };
  if (rect) {
    const gap = 14;
    const cardW = 296, cardH = 176;
    const vw = window.innerWidth, vh = window.innerHeight;
    let top = rect.top + rect.height + gap;
    let left = rect.left;
    // region 模式：高亮左侧整块区域，但卡片放到主内容区（视口比例锚点）
    if (placement === "region" && cardAnchor) {
      top = vh * cardAnchor.top;
      left = vw * cardAnchor.left;
    }
    if (placement === "top") top = rect.top - cardH - gap;
    if (placement === "right") { left = rect.left + rect.width + gap; top = rect.top - 30; }
    if (placement === "left") { left = rect.left - cardW - gap; top = rect.top - 30; }
    // 目标在下半屏时，卡片优先放上方，避免遮住目标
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

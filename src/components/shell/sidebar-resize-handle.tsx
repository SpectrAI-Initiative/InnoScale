"use client";

import { useRef } from "react";
import type { RefObject } from "react";

export type SidebarSide = "left" | "right";

export function SidebarResizeHandle({ side, container, onResize }: {
  side: SidebarSide;
  container: RefObject<HTMLDivElement | null>;
  onResize: (side: SidebarSide, width: number) => void;
}) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const direction = side === "left" ? 1 : -1;
  const currentWidth = () => container.current
    ?.querySelector(side === "left" ? ":scope > .rail" : ":scope > .cfp-panel")
    ?.getBoundingClientRect().width;

  return (
    <div
      className={`workspace-sidebar-handle workspace-sidebar-handle-${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={side === "left" ? "调整左侧栏宽度" : "调整文件预览栏宽度"}
      tabIndex={0}
      onPointerDown={(event) => {
        const width = currentWidth();
        if (!width || event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width };
      }}
      onPointerMove={(event) => {
        if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        onResize(side, drag.current.width + (event.clientX - drag.current.x) * direction);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const width = currentWidth();
        if (!width) return;
        event.preventDefault();
        onResize(side, width + (event.key === "ArrowLeft" ? -16 : 16) * direction);
      }}
    />
  );
}

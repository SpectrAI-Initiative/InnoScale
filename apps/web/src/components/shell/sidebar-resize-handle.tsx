import { useRef } from "react";
import type { RefObject } from "react";
import { ChevronLeft } from "lucide-react";

export type SidebarSide = "left" | "right";

const CLICK_SLOP_PX = 5;

export function SidebarResizeHandle({
  side,
  container,
  onResize,
  collapsed = false,
  onToggleCollapse,
  onResizeGestureChange,
}: {
  side: SidebarSide;
  container: RefObject<HTMLDivElement | null>;
  onResize: (side: SidebarSide, width: number) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** True while the pointer is actively dragging width (disables collapse transitions). */
  onResizeGestureChange?: (active: boolean) => void;
}) {
  const drag = useRef<{ x: number; width: number; moved: boolean } | null>(null);
  const direction = side === "left" ? 1 : -1;
  const currentWidth = () => {
    if (side === "left" && collapsed) return 0;
    return container.current
      ?.querySelector(side === "left" ? ":scope > .rail" : ":scope > .cfp-panel")
      ?.getBoundingClientRect().width;
  };

  const endGesture = () => {
    onResizeGestureChange?.(false);
  };

  const finishPointer = (target: HTMLElement, pointerId: number) => {
    const session = drag.current;
    const wasDragging = Boolean(session?.moved);
    drag.current = null;
    if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    if (wasDragging) endGesture();
    if (!session || session.moved || !onToggleCollapse || side !== "left") return;
    onToggleCollapse();
  };

  return (
    <div
      className={[
        "workspace-sidebar-handle",
        `workspace-sidebar-handle-${side}`,
        side === "left" && collapsed ? "is-collapsed" : "",
        side === "left" ? "workspace-sidebar-handle-rail" : "",
      ].filter(Boolean).join(" ")}
      role="separator"
      aria-orientation="vertical"
      aria-label={
        side === "left"
          ? (collapsed ? "展开侧栏，或向右拖拽调整宽度" : "拖拽调整左侧栏宽度，点击收起")
          : "调整文件预览栏宽度"
      }
      aria-expanded={side === "left" ? !collapsed : undefined}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const width = currentWidth();
        if (width === undefined) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width, moved: false };
      }}
      onPointerMove={(event) => {
        if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const delta = (event.clientX - drag.current.x) * direction;
        if (!drag.current.moved && Math.abs(event.clientX - drag.current.x) < CLICK_SLOP_PX) return;
        if (!drag.current.moved) {
          drag.current.moved = true;
          onResizeGestureChange?.(true);
        }
        onResize(side, drag.current.width + delta);
      }}
      onPointerUp={(event) => finishPointer(event.currentTarget, event.pointerId)}
      onLostPointerCapture={() => {
        if (drag.current?.moved) endGesture();
        drag.current = null;
      }}
      onKeyDown={(event) => {
        if (side === "left" && onToggleCollapse && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onToggleCollapse();
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const width = currentWidth() ?? 0;
        event.preventDefault();
        onResize(side, width + (event.key === "ArrowLeft" ? -16 : 16) * direction);
      }}
    >
      {side === "left" && onToggleCollapse && (
        <button
          type="button"
          className="workspace-sidebar-handle-toggle"
          tabIndex={-1}
          aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
          title={collapsed ? "展开侧栏" : "收起侧栏"}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onToggleCollapse();
          }}
          onPointerDown={(event) => {
            // Keep the edge drag for the gutter; the pill is click-only.
            event.stopPropagation();
          }}
        >
          <ChevronLeft aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

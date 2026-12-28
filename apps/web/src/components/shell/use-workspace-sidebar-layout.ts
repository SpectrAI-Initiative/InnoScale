import { useCallback, useEffect, useState, type CSSProperties } from "react";
import type { RefObject } from "react";
import type { SidebarSide } from "./sidebar-resize-handle";

const RAIL_WIDTH_KEY = "innoscale:workspace-rail-width";
const PREVIEW_WIDTH_KEY = "innoscale:workspace-preview-width";
const RAIL_COLLAPSED_KEY = "innoscale:workspace-rail-collapsed";

const RAIL_BOUNDS = { min: 150, max: 420 } as const;
const PREVIEW_BOUNDS = { min: 260, max: 800 } as const;

/** Dragging the left rail below this snaps it closed (same edge control as click-to-collapse). */
export const RAIL_COLLAPSE_SNAP = 112;

function readStoredWidth(key: string): number | undefined {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredWidth(key: string, width: number) {
  try { localStorage.setItem(key, String(width)); } catch { /* 隐私模式忽略 */ }
}

function readStoredCollapsed(): boolean {
  try { return localStorage.getItem(RAIL_COLLAPSED_KEY) === "1"; } catch { return false; }
}

function writeStoredCollapsed(collapsed: boolean) {
  try { localStorage.setItem(RAIL_COLLAPSED_KEY, collapsed ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
}

export function clampSidebarWidth(side: SidebarSide, width: number, containerWidth: number) {
  const { min, max } = side === "left" ? RAIL_BOUNDS : PREVIEW_BOUNDS;
  return Math.round(Math.max(min, Math.min(max, containerWidth || max, width)));
}

/** Pure gesture resolve for the left rail edge: collapse snap vs normal resize. */
export function resolveLeftRailWidth(width: number): "collapse" | "resize" {
  return width < RAIL_COLLAPSE_SNAP ? "collapse" : "resize";
}

export function useWorkspaceSidebarLayout(container: RefObject<HTMLDivElement | null>) {
  const [sidebarWidths, setSidebarWidths] = useState<Partial<Record<SidebarSide, number>>>({});
  const [railCollapsed, setRailCollapsed] = useState(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const left = readStoredWidth(RAIL_WIDTH_KEY);
      const right = readStoredWidth(PREVIEW_WIDTH_KEY);
      setSidebarWidths({
        ...(left === undefined ? {} : { left }),
        ...(right === undefined ? {} : { right }),
      });
      setRailCollapsed(readStoredCollapsed());
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const collapseRail = useCallback(() => {
    setRailCollapsed(true);
    writeStoredCollapsed(true);
  }, []);

  const expandRail = useCallback(() => {
    setRailCollapsed(false);
    writeStoredCollapsed(false);
  }, []);

  const resizeSidebar = useCallback((side: SidebarSide, width: number) => {
    if (side === "left" && resolveLeftRailWidth(width) === "collapse") {
      collapseRail();
      return;
    }

    const limit = container.current?.clientWidth ?? (side === "left" ? RAIL_BOUNDS.max : PREVIEW_BOUNDS.max);
    const bounded = clampSidebarWidth(side, width, limit);
    setSidebarWidths((current) => {
      if (current[side] === bounded) return current;
      writeStoredWidth(side === "left" ? RAIL_WIDTH_KEY : PREVIEW_WIDTH_KEY, bounded);
      return { ...current, [side]: bounded };
    });
    if (side === "left") expandRail();
  }, [collapseRail, container, expandRail]);

  const toggleRailCollapsed = useCallback(() => {
    setRailCollapsed((current) => {
      const next = !current;
      writeStoredCollapsed(next);
      return next;
    });
  }, []);

  const sidebarStyle = {
    "--workspace-rail-user": sidebarWidths.left === undefined ? undefined : `${sidebarWidths.left}px`,
    "--workspace-preview-user": sidebarWidths.right === undefined ? undefined : `${sidebarWidths.right}px`,
  } as CSSProperties;

  return {
    sidebarStyle,
    railCollapsed,
    toggleRailCollapsed,
    resizeSidebar,
  };
}

import { describe, expect, it } from "vitest";
import {
  clampSidebarWidth,
  RAIL_COLLAPSE_SNAP,
  resolveLeftRailWidth,
} from "./use-workspace-sidebar-layout";

describe("clampSidebarWidth", () => {
  it("clamps the left rail between 150 and 420", () => {
    expect(clampSidebarWidth("left", 80, 1400)).toBe(150);
    expect(clampSidebarWidth("left", 246, 1400)).toBe(246);
    expect(clampSidebarWidth("left", 900, 1400)).toBe(420);
  });

  it("never exceeds the container width", () => {
    expect(clampSidebarWidth("left", 400, 200)).toBe(200);
    expect(clampSidebarWidth("right", 700, 500)).toBe(500);
  });

  it("clamps the preview pane between 260 and 800", () => {
    expect(clampSidebarWidth("right", 100, 1400)).toBe(260);
    expect(clampSidebarWidth("right", 520, 1400)).toBe(520);
    expect(clampSidebarWidth("right", 1200, 1400)).toBe(800);
  });
});

describe("resolveLeftRailWidth", () => {
  it("snaps to collapse below the shared edge threshold", () => {
    expect(resolveLeftRailWidth(RAIL_COLLAPSE_SNAP - 1)).toBe("collapse");
    expect(resolveLeftRailWidth(0)).toBe("collapse");
  });

  it("keeps resizing at or above the threshold", () => {
    expect(resolveLeftRailWidth(RAIL_COLLAPSE_SNAP)).toBe("resize");
    expect(resolveLeftRailWidth(246)).toBe("resize");
  });
});

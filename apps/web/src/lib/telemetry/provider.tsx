import { useEffect, type ReactNode } from "react";
import { isUiButtonActionId, isUiZone } from "./actions";
import { flushTelemetryBeacon, trackButtonClick } from "./client";

function isElementDisabled(element: Element): boolean {
  if ("disabled" in element && (element as HTMLButtonElement).disabled === true) {
    return true;
  }
  if (element.getAttribute("aria-disabled") === "true") {
    return true;
  }
  return Boolean(element.closest("[disabled], [aria-disabled='true']"));
}

/**
 * Global semantic button telemetry provider.
 * Uses capture-phase click delegation and strictly tracks elements with a valid
 * `data-track-id` attribute (no automatic DOM fallback), skipping elements inside
 * `[data-track-ignore]`. Also flushes queued events via beacon on browser/tab close
 * or backgrounding (`visibilitychange(hidden)` + `pagehide`).
 */
export function TelemetryProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const onClickCapture = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest("[data-track-ignore]")) return;

      const tracked = target.closest("[data-track-id]");
      if (!tracked || isElementDisabled(tracked)) return;

      const actionId = tracked.getAttribute("data-track-id")?.trim() ?? "";
      if (!isUiButtonActionId(actionId)) return;

      const rawZone = tracked.getAttribute("data-track-zone")?.trim() ?? "";
      const uiZone = isUiZone(rawZone) ? rawZone : "rail";
      const targetId = tracked.getAttribute("data-track-target-id")?.trim() || undefined;
      const label =
        tracked.getAttribute("data-track-label") ||
        tracked.getAttribute("aria-label") ||
        tracked.textContent ||
        undefined;

      trackButtonClick(actionId, { uiZone, label, targetId });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushTelemetryBeacon("visibility_hidden");
      }
    };

    const onPageHide = () => {
      flushTelemetryBeacon("page_hide");
    };

    document.addEventListener("click", onClickCapture, true);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      document.removeEventListener("click", onClickCapture, true);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  return <>{children}</>;
}

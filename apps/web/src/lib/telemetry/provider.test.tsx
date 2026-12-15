import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { resetTelemetryClientForTests } from "./client";
import { TelemetryProvider } from "./provider";

describe("TelemetryProvider", () => {
  const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalVisibility) {
      Object.defineProperty(document, "visibilityState", originalVisibility);
    } else {
      Reflect.deleteProperty(document, "visibilityState");
    }
    resetTelemetryClientForTests();
  });

  it("tracks only buttons with data-track-id (even when child stops propagation) and ignores unmarked, disabled, and data-track-ignore buttons", () => {
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { ...navigator, sendBeacon });

    render(
      <TelemetryProvider>
        <div>
          <button
            type="button"
            data-track-id="session.agent.create"
            data-track-zone="rail"
            data-track-target-id="ses_new"
            onClick={(e) => e.stopPropagation()}
          >
            <span>新建对话</span>
          </button>

          <button type="button">未标注按钮</button>

          <button
            type="button"
            disabled
            data-track-id="runtime.retry"
            data-track-zone="runtime"
          >
            已禁用重试
          </button>

          <div
            role="button"
            data-track-id="session.agent.select"
            data-track-zone="rail"
            data-track-target-id="ses_1"
          >
            <span>对话 1</span>
            <button type="button" data-track-ignore="true">
              更多
            </button>
          </div>
        </div>
      </TelemetryProvider>,
    );

    fireEvent.click(screen.getByText("新建对话"));
    fireEvent.click(screen.getByText("未标注按钮"));
    fireEvent.click(screen.getByText("已禁用重试"));
    fireEvent.click(screen.getByText("更多"));

    window.dispatchEvent(new Event("pagehide"));

    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const [, blob] = sendBeacon.mock.calls[0] as unknown as [string, Blob];
    expect(blob).toBeInstanceOf(Blob);
    return blob.text().then((raw) => {
      const parsed = JSON.parse(raw) as { events: Array<{ actionId: string; target?: { targetId?: string } }> };
      expect(parsed.events).toHaveLength(1);
      expect(parsed.events[0]).toMatchObject({
        actionId: "session.agent.create",
        target: { targetId: "ses_new" },
      });
    });
  });

  it("flushes via sendBeacon on visibilitychange hidden and pagehide without duplicate sends", () => {
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { ...navigator, sendBeacon });

    render(
      <TelemetryProvider>
        <button type="button" data-track-id="nav.skills.open" data-track-zone="header">
          技能库
        </button>
      </TelemetryProvider>,
    );

    fireEvent.click(screen.getByText("技能库"));

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));

    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostOverview } from "@/api/sandbox-hosts";
import { LocaleProvider } from "@/i18n/locale-provider";
import { HostCapsule, HostDot } from "./host-capsule";
import { HostOverviewProvider } from "./host-overview";

const OVERVIEW: HostOverview = {
  limit: 2,
  activeCount: 2,
  hosts: [
    { productSessionId: "ses-run", workspaceId: "ws-1", state: "running", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: true },
    { productSessionId: "ses-idle", workspaceId: "ws-1", state: "idle", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: true },
    { productSessionId: "ses-zz", workspaceId: "ws-2", state: "sleeping", lastActiveAt: new Date().toISOString(), readyAt: null, holdsSlot: false, name: "Old study" },
  ],
};

describe("HostCapsule", () => {
  afterEach(() => cleanup());

  it("shows slots in use, lists every host with its state, and sleeps an idle one", async () => {
    const fetchOverview = vi.fn().mockResolvedValue(OVERVIEW);
    const sleepImpl = vi.fn().mockResolvedValue(undefined);
    const releaseImpl = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    render(
      <LocaleProvider>
      <HostOverviewProvider fetchOverview={fetchOverview} sleepImpl={sleepImpl} releaseImpl={releaseImpl} poll={false}>
        <HostCapsule
          sessionNames={new Map([["ses-run", "Running study"], ["ses-idle", "Idle study"]])}
          currentSessionId="ses-run"
          onOpenSession={onOpenSession}
        />
      </HostOverviewProvider>
      </LocaleProvider>,
    );

    expect(await screen.findByTestId("host-capsule-count")).toHaveTextContent("2/2");
    fireEvent.click(screen.getByTestId("host-capsule"));

    expect(screen.getByTestId("host-row-ses-run")).toHaveAttribute("data-host-state", "running");
    expect(screen.getByTestId("host-row-ses-idle")).toHaveTextContent("Idle study");
    expect(screen.getByTestId("host-row-ses-zz")).toHaveTextContent("Old study");
    // Only an idle host can be put to sleep; a running one is never preempted from here.
    expect(screen.queryByTestId("host-sleep-ses-run")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId("host-sleep-ses-idle"));
    });
    expect(sleepImpl).toHaveBeenCalledWith("ses-idle");
    await waitFor(() => expect(fetchOverview).toHaveBeenCalledTimes(3));
  });

  it("hides itself when the control plane has no broker", async () => {
    const { ApiError } = await import("@/api/http");
    const fetchOverview = vi.fn().mockRejectedValue(new ApiError(404, "Not Found"));
    render(
      <LocaleProvider>
      <HostOverviewProvider fetchOverview={fetchOverview} poll={false}>
        <HostCapsule sessionNames={new Map()} currentSessionId={null} onOpenSession={vi.fn()} />
      </HostOverviewProvider>
      </LocaleProvider>,
    );
    await waitFor(() => expect(fetchOverview).toHaveBeenCalled());
    expect(screen.queryByTestId("host-capsule")).toBeNull();
  });

  it("renders a dedicated queueing icon for the queued state", () => {
    render(
      <LocaleProvider>
        <HostDot state="queued" />
      </LocaleProvider>,
    );
    const dot = screen.getByTestId("host-dot");
    expect(dot).toHaveAttribute("data-host-state", "queued");
    expect(dot).toHaveAttribute("aria-label", "排队中");
    expect(dot.querySelector("svg")).not.toBeNull();
  });
});

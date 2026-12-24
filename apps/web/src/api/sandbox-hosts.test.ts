import { describe, expect, it } from "vitest";
import { parseHostOverview, slotAvailableFor, type HostOverview } from "./sandbox-hosts";

const overview = (hosts: HostOverview["hosts"], limit = 2): HostOverview => ({
  limit,
  activeCount: hosts.filter((host) => host.holdsSlot).length,
  hosts,
});

const host = (productSessionId: string, state: HostOverview["hosts"][number]["state"]) => ({
  productSessionId,
  workspaceId: "ws-1",
  state,
  lastActiveAt: "2026-12-06T00:00:00.000Z",
  readyAt: null,
  holdsSlot: state === "starting" || state === "running" || state === "idle",
});

describe("host overview", () => {
  it("parses the control plane answer and drops malformed hosts", () => {
    expect(
      parseHostOverview({
        limit: 2,
        activeCount: 1,
        hosts: [
          { productSessionId: "a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-06T00:00:00.000Z", readyAt: null, holdsSlot: true, name: "Agent 1" },
          { productSessionId: "b", state: "bound" },
          { state: "idle" },
        ],
      }),
    ).toEqual({
      limit: 2,
      activeCount: 1,
      hosts: [
        { productSessionId: "a", workspaceId: "ws-1", state: "running", lastActiveAt: "2026-12-06T00:00:00.000Z", readyAt: null, holdsSlot: true, name: "Agent 1" },
      ],
    });
  });

  it("knows when continue would get a slot", () => {
    // Below the cap.
    expect(slotAvailableFor(overview([host("a", "running")]), "c")).toBe(true);
    // At the cap, but an idle host would be put to sleep for us.
    expect(slotAvailableFor(overview([host("a", "running"), host("b", "idle")]), "c")).toBe(true);
    // At the cap with only running/starting hosts: wait.
    expect(slotAvailableFor(overview([host("a", "running"), host("b", "starting")]), "c")).toBe(false);
    // Sleeping hosts never count.
    expect(slotAvailableFor(overview([host("a", "running"), host("b", "running"), host("c", "sleeping")]), "c")).toBe(false);
    // The conversation already holds a slot.
    expect(slotAvailableFor(overview([host("a", "running"), host("c", "idle")]), "c")).toBe(true);
    // Platform cap reached: blocked only when neither user nor platform has idle hosts.
    expect(
      slotAvailableFor(
        {
          limit: 2,
          activeCount: 1,
          hosts: [host("a", "running")],
          platform: { limit: 4, activeCount: 4, idleCount: 0 },
        },
        "c",
      ),
    ).toBe(false);
    // Platform cap reached, but platform has an idle host that can be yielded.
    expect(
      slotAvailableFor(
        {
          limit: 2,
          activeCount: 1,
          hosts: [host("a", "running")],
          platform: { limit: 4, activeCount: 4, idleCount: 1 },
        },
        "c",
      ),
    ).toBe(true);
  });
});

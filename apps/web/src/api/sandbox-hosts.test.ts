import { describe, expect, it } from "vitest";
import { parseHostOverview, queueReasonFor, slotAvailableFor, type HostOverview } from "./sandbox-hosts";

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
    // Anti-line-jumping: if another session is already in overview.queue, a new session cannot bypass it.
    expect(
      slotAvailableFor(
        {
          limit: 2,
          activeCount: 1,
          hosts: [host("a", "running")],
          queue: [
            {
              productSessionId: "q1",
              workspaceId: "ws-1",
              status: "queued",
              reason: "user_quota",
              prompt: "hello",
              userPosition: 1,
              userTotal: 1,
              aheadCount: 0,
              createdAt: "2026-12-24T00:00:00.000Z",
            },
          ],
        },
        "c",
      ),
    ).toBe(false);
  });

  it("parses overview.queue when present and derives queueReasonFor", () => {
    const parsed = parseHostOverview({
      limit: 3,
      activeCount: 1,
      hosts: [host("a", "running")],
      platform: { limit: 4, activeCount: 4, idleCount: 0 },
      queue: [
        {
          productSessionId: "q1",
          workspaceId: "ws-1",
          status: "dispatching",
          reason: "platform_capacity",
          prompt: "queued prompt",
          userPosition: 1,
          userTotal: 2,
          aheadCount: 3,
          createdAt: "2026-12-24T10:00:00.000Z",
          name: "Task Q1",
        },
      ],
    });
    expect(parsed.queue).toEqual([
      {
        productSessionId: "q1",
        workspaceId: "ws-1",
        status: "dispatching",
        reason: "platform_capacity",
        prompt: "queued prompt",
        userPosition: 1,
        userTotal: 2,
        aheadCount: 3,
        createdAt: "2026-12-24T10:00:00.000Z",
        name: "Task Q1",
      },
    ]);
    expect(queueReasonFor(parsed, "q1")).toBe("platform_capacity");
    expect(queueReasonFor(overview([host("a", "running"), host("b", "running")]), "c")).toBe("user_quota");
  });
});

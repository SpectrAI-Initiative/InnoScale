import { describe, expect, it, vi } from "vitest";
import { SandboxEventHub } from "./event-hub";

describe("platform availability", () => {
  it("wakes idle subscribers on crossing the cap without broadcasting tenant details", async () => {
    const hub = new SandboxEventHub();
    const alice = vi.fn();
    const charlie = vi.fn();
    hub.subscribe("alice", alice);
    hub.subscribe("charlie", charlie);
    hub.publishUser("alice", "creating");
    const update = (activeCount: number, idleCount: number) =>
      hub.refreshCapacity(async () => ({ activeCount, idleCount, limit: 3 }));
    await update(2, 0);
    await update(3, 1);
    expect(charlie).not.toHaveBeenCalled();
    await update(3, 0);
    await update(3, 0);
    expect(charlie).toHaveBeenCalledExactlyOnceWith({ version: 2, reason: "platform_availability" });
    await update(2, 0);
    expect(charlie).toHaveBeenCalledTimes(2);
    expect(alice).toHaveBeenCalledTimes(3);
  });
});

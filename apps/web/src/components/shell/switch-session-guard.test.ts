import { describe, expect, it, vi } from "vitest";
import { countActiveSandboxes, readSandboxQuota, shouldConfirmSessionSwitch } from "./switch-session-guard";

describe("shouldConfirmSessionSwitch", () => {
  it("never interrupts switching because running turns stay alive in the background", () => {
    expect(shouldConfirmSessionSwitch(true, true, "a", "b")).toBe(false);
    expect(shouldConfirmSessionSwitch(true, false, "a", "b")).toBe(false);
    expect(shouldConfirmSessionSwitch(false, true, "a", "b")).toBe(false);
    expect(shouldConfirmSessionSwitch(true, true, "a", "a")).toBe(false);
    expect(shouldConfirmSessionSwitch(true, true, null, "b")).toBe(false);
  });
});

describe("sandbox quota for the switch prompt", () => {
  it("counts creating, bound and busy, and ignores paused", () => {
    expect(countActiveSandboxes([
      { status: "bound" },
      { status: "busy" },
      { status: "creating" },
      { status: "paused" },
      { status: "terminated" },
    ])).toBe(3);
  });

  it("reads used and limit from /api/sandbox/me", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sandboxes: [{ status: "busy" }, { status: "paused" }] }),
    });
    await expect(readSandboxQuota(fetchImpl as unknown as typeof fetch)).resolves.toEqual({ used: 1, limit: 2 });
  });
});

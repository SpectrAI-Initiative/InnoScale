import { beforeEach, describe, expect, it, vi } from "vitest";

describe("agent-processor startup", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("loads without the retired agent tool registry", { timeout: 30_000 }, async () => {
    const imported = await import("./agent-processor");
    expect(imported.processAgentMessage).toEqual(expect.any(Function));
  });
});

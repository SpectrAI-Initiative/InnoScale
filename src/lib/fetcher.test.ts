import { afterEach, describe, expect, it, vi } from "vitest";
import { fetcher, swrFetcher } from "./fetcher";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fetcher / swrFetcher", () => {
  it("returns JSON for successful responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ hasAIKey: true }),
      }),
    );

    await expect(fetcher("/api/settings")).resolves.toEqual({ hasAIKey: true });
    await expect(swrFetcher("/api/settings")).resolves.toEqual({ hasAIKey: true });
  });

  it("rejects non-OK responses so error JSON is not treated as data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({
          error: "EACCES: permission denied, mkdir '/research/users/user-a'",
        }),
      }),
    );

    await expect(fetcher("/api/settings")).rejects.toThrow(/EACCES/);
    await expect(swrFetcher("/api/settings")).rejects.toThrow(/EACCES/);
  });
});

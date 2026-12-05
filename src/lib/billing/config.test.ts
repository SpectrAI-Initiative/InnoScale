import { afterEach, describe, expect, it, vi } from "vitest";
import { freeGrantPolicy } from "./config";
afterEach(() => vi.unstubAllEnvs());
describe("free grant window", () => {
  it("defaults to disabled", () => {
    vi.stubEnv("BILLING_FREE_GRANT_ENABLED", "false");
    expect(freeGrantPolicy().active).toBe(false);
  });
  it("requires a deadline when enabled", () => {
    vi.stubEnv("BILLING_FREE_GRANT_ENABLED", "true");
    vi.stubEnv("BILLING_FREE_GRANT_UNTIL", "");
    expect(() => freeGrantPolicy()).toThrow();
  });
  it("ends at the configured instant", () => {
    vi.stubEnv("BILLING_FREE_GRANT_ENABLED", "true");
    vi.stubEnv("BILLING_FREE_GRANT_UNTIL", "2026-12-31T15:59:59+08:00");
    vi.stubEnv("BILLING_PERIOD_FREE_CREDITS", "5000");
    expect(freeGrantPolicy(new Date("2026-12-31T07:59:59Z"))).toMatchObject({ active: true, credits: 5000 });
    expect(freeGrantPolicy(new Date("2026-12-31T08:00:00Z"))).toMatchObject({ active: false });
  });
});

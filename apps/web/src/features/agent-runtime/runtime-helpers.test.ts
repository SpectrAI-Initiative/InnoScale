import { afterEach, describe, expect, it, vi } from "vitest";
import { arrearsParts } from "./billing-duration";
import { parseAppMessage } from "./opencode/bridge";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("arrearsParts", () => {
  it("splits the time since the arrears began into whole days, hours and minutes", () => {
    const since = Date.UTC(2026, 10, 30, 10, 0, 0);
    expect(arrearsParts(new Date(since).toISOString(), since + (2 * 1_440 + 7 * 60 + 5) * 60_000)).toEqual({
      days: 2,
      hours: 7,
      minutes: 5,
    });
    expect(arrearsParts(new Date(since).toISOString(), since)).toEqual({ days: 0, hours: 0, minutes: 0 });
  });

  it("never counts backwards", () => {
    const since = Date.UTC(2026, 10, 30, 10, 0, 0);
    expect(arrearsParts(new Date(since).toISOString(), since - 3_600_000)).toEqual({ days: 0, hours: 0, minutes: 0 });
    expect(arrearsParts("not a date", since)).toEqual({ days: 0, hours: 0, minutes: 0 });
  });
});

describe("parseAppMessage", () => {
  it("accepts the hello and ready messages of the App page", () => {
    expect(parseAppMessage({ source: "opencode-app", type: "hello", pinId: "v2.4.2", version: "v2.4.2" })).toEqual({
      source: "opencode-app",
      type: "hello",
      pinId: "v2.4.2",
      version: "v2.4.2",
    });
    expect(parseAppMessage({ source: "opencode-app", type: "hello", pinId: "v2.4.2" })).toMatchObject({ pinId: "v2.4.2", version: null });
    expect(parseAppMessage({ source: "opencode-app", type: "ready" })).toEqual({ source: "opencode-app", type: "ready" });
  });

  it("ignores everything else, whatever it claims to be", () => {
    expect(parseAppMessage({ source: "someone-else", type: "hello", pinId: "v9" })).toBeNull();
    expect(parseAppMessage({ source: "opencode-app", type: "hello" })).toBeNull();
    expect(parseAppMessage({ source: "opencode-app", type: "mount", pinId: "v2.4.2" })).toBeNull();
    expect(parseAppMessage("ready")).toBeNull();
    expect(parseAppMessage(null)).toBeNull();
  });
});

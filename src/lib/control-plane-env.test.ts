import { describe, expect, it } from "vitest";
import { readControlPlaneEnv } from "./control-plane-env";

describe("readControlPlaneEnv", () => {
  it("defaults to prod when unset or blank", () => {
    expect(readControlPlaneEnv({})).toBe("prod");
    expect(readControlPlaneEnv({ CONTROL_PLANE_ENV: "" })).toBe("prod");
    expect(readControlPlaneEnv({ CONTROL_PLANE_ENV: "  " })).toBe("prod");
  });

  it("returns the trimmed value when set", () => {
    expect(readControlPlaneEnv({ CONTROL_PLANE_ENV: "pre" })).toBe("pre");
    expect(readControlPlaneEnv({ CONTROL_PLANE_ENV: " daily " })).toBe("daily");
  });
});

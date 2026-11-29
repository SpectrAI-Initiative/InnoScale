import { describe, expect, it } from "vitest";
import { readCosConfig, requireCosConfig } from "./cos-config";

describe("readCosConfig", () => {
  it("returns null when secrets are missing", () => {
    expect(readCosConfig({})).toBeNull();
    expect(
      readCosConfig({
        COS_BUCKET: "innoscale-agent-history-daily-1301089369",
        COS_REGION: "ap-shanghai",
      }),
    ).toBeNull();
  });

  it("defaults key prefix to agent and keeps daily/prod on different buckets", () => {
    const daily = readCosConfig({
      COS_SECRET_ID: "AKIDdaily",
      COS_SECRET_KEY: "daily-secret",
      COS_BUCKET: "innoscale-agent-history-daily-1301089369",
      COS_REGION: "ap-shanghai",
    });
    const prod = readCosConfig({
      COS_SECRET_ID: "AKIDprod",
      COS_SECRET_KEY: "prod-secret",
      COS_BUCKET: "innoscale-agent-history-prod-1301089369",
      COS_REGION: "ap-shanghai",
      COS_KEY_PREFIX: "/agent/",
    });
    expect(daily).toEqual({
      secretId: "AKIDdaily",
      secretKey: "daily-secret",
      bucket: "innoscale-agent-history-daily-1301089369",
      region: "ap-shanghai",
      keyPrefix: "agent",
    });
    expect(prod?.bucket).toBe("innoscale-agent-history-prod-1301089369");
    expect(prod?.secretId).not.toBe(daily?.secretId);
    expect(prod?.keyPrefix).toBe("agent");
  });
});

describe("requireCosConfig", () => {
  it("throws when COS is not configured", () => {
    expect(() => requireCosConfig({})).toThrow(/COS_BUCKET/);
  });
});

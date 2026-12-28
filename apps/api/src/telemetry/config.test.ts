import { describe, expect, it } from "vitest";
import { readTelemetryConfig } from "./config";

describe("readTelemetryConfig", () => {
  it("defaults to TELEMETRY_MODE=off and ignores empty CLS_* placeholders", () => {
    const config = readTelemetryConfig({
      TELEMETRY_MODE: "",
      TELEMETRY_ENV: "",
      TELEMETRY_LOG_DIR: "",
      TELEMETRY_LOCAL_LOG_MAX_MB: "",
      CLS_REGION: "",
      CLS_TOPIC_ID: "",
      CLS_SECRET_ID: "",
      CLS_SECRET_KEY: "",
    });

    expect(config).toEqual({
      mode: "off",
      env: "daily",
      logDir: "/app/data/telemetry",
      localLogMaxMb: 512,
    });
  });

  it("allows local mode without CLS credentials", () => {
    const config = readTelemetryConfig({
      TELEMETRY_MODE: "local",
      TELEMETRY_ENV: "prod",
      TELEMETRY_LOG_DIR: "/tmp/tel",
      TELEMETRY_LOCAL_LOG_MAX_MB: "128",
    });

    expect(config).toEqual({
      mode: "local",
      env: "prod",
      logDir: "/tmp/tel",
      localLogMaxMb: 128,
    });
  });

  it.each(["pre", "pre2", "pre3"])("accepts the pre stack %s as TELEMETRY_ENV", (env) => {
    expect(readTelemetryConfig({ TELEMETRY_ENV: env }).env).toBe(env);
  });

  it.each(["staging", "pre0", "pre-2", "prod2"])("rejects unknown TELEMETRY_ENV %s", (env) => {
    expect(() => readTelemetryConfig({ TELEMETRY_ENV: env })).toThrow(/TELEMETRY_ENV/);
  });

  it("builds external and internal CLS hosts from CLS_REGION", () => {
    const ext = readTelemetryConfig({
      TELEMETRY_MODE: "cls",
      CLS_REGION: "ap-shanghai",
      CLS_TOPIC_ID: "topic-1",
      CLS_SECRET_ID: "sid",
      CLS_SECRET_KEY: "skey",
    });
    expect(ext.cls).toEqual({
      scheme: "https",
      host: "ap-shanghai.cls.tencentcs.com",
      baseUrl: "https://ap-shanghai.cls.tencentcs.com",
      topicId: "topic-1",
      secretId: "sid",
      secretKey: "skey",
    });

    const internal = readTelemetryConfig({
      TELEMETRY_MODE: "cls",
      CLS_REGION: "ap-shanghai",
      CLS_INTERNAL: "true",
      CLS_TOPIC_ID: "topic-1",
      CLS_SECRET_ID: "sid",
      CLS_SECRET_KEY: "skey",
    });
    expect(internal.cls?.host).toBe("ap-shanghai.cls.tencentyun.com");
  });

  it("accepts explicit CLS_ENDPOINT override including http for tests", () => {
    const config = readTelemetryConfig({
      TELEMETRY_MODE: "cls",
      CLS_ENDPOINT: "http://127.0.0.1:9999/",
      CLS_TOPIC_ID: "topic-1",
      CLS_SECRET_ID: "sid",
      CLS_SECRET_KEY: "skey",
    });
    expect(config.cls).toEqual({
      scheme: "http",
      host: "127.0.0.1:9999",
      baseUrl: "http://127.0.0.1:9999",
      topicId: "topic-1",
      secretId: "sid",
      secretKey: "skey",
    });
  });

  it("throws when TELEMETRY_MODE=cls is missing required CLS fields", () => {
    expect(() =>
      readTelemetryConfig({
        TELEMETRY_MODE: "cls",
        CLS_REGION: "ap-shanghai",
      }),
    ).toThrow(/CLS_TOPIC_ID/);

    expect(() =>
      readTelemetryConfig({
        TELEMETRY_MODE: "cls",
        CLS_TOPIC_ID: "topic-1",
        CLS_SECRET_ID: "sid",
        CLS_SECRET_KEY: "skey",
      }),
    ).toThrow(/CLS_REGION or CLS_ENDPOINT/);
  });
});

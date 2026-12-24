import { describe, expect, it } from "vitest";
import { assertRuntimeEnvAllowed, pinFromImage, readBrokerConfig } from "./config";
import { SandboxConfigError } from "./errors";
import { resolveTier } from "./tiers";

const remoteDocker = {
  SANDBOX_MODE: "remote",
  SANDBOX_PROVIDER: "docker",
  SANDBOX_DOCKER_ALLOWED: "true",
  SANDBOX_RUNTIME_IMAGE: "registry.example/innoscale-opencode-runtime:v2.4.2",
};

describe("readBrokerConfig", () => {
  it("defaults to off, AGS, two sandboxes per user and the general tier", () => {
    expect(readBrokerConfig({})).toMatchObject({
      mode: "off",
      provider: "ags",
      maxPerUser: 2,
      defaultTier: "general",
      idleTtlSec: 1800,
      pausedTtlSec: 86_400,
      busyIdleTimeoutSec: 1200,
      ags: { maxSnapshots: 10, maxPaused: 10 },
    });
    expect(readBrokerConfig({ SANDBOX_AGS_MAX_SNAPSHOTS: "9" }).ags.maxSnapshots).toBe(9);
    expect(readBrokerConfig({ SANDBOX_PAUSED_TTL_SEC: "600" }).pausedTtlSec).toBe(600);
    expect(readBrokerConfig({ SANDBOX_PAUSED_TTL_SEC: "0" }).pausedTtlSec).toBe(0);
    expect(readBrokerConfig({ SANDBOX_BUSY_IDLE_TIMEOUT_SEC: "180" }).busyIdleTimeoutSec).toBe(180);
    expect(() => readBrokerConfig({ SANDBOX_BUSY_IDLE_TIMEOUT_SEC: "30" })).toThrow(SandboxConfigError);
    expect(readBrokerConfig({ SANDBOX_AGS_MAX_PAUSED: "6" }).ags.maxPaused).toBe(6);
    expect(readBrokerConfig({ SANDBOX_AGS_MAX_PAUSED: "0" }).ags.maxPaused).toBe(0);
  });

  it("never allows more than two sandboxes per user during the free period", () => {
    expect(() => readBrokerConfig({ SANDBOX_MAX_PER_USER: "3" })).toThrow(SandboxConfigError);
    expect(readBrokerConfig({ SANDBOX_MAX_PER_USER: "1" }).maxPerUser).toBe(1);
  });

  it("refuses the docker provider unless explicitly allowed (never online)", () => {
    expect(() => readBrokerConfig({ ...remoteDocker, SANDBOX_DOCKER_ALLOWED: undefined })).toThrow(/must not be used online/);
    expect(readBrokerConfig(remoteDocker).provider).toBe("docker");
  });

  it("rejects local_exec, which would run agent tools on the app host", () => {
    expect(() => readBrokerConfig({ SANDBOX_MODE: "local_exec" })).toThrow(/local_exec is not supported/);
  });

  it("requires a runtime image in remote mode and derives the pin from its tag", () => {
    expect(() => readBrokerConfig({ ...remoteDocker, SANDBOX_RUNTIME_IMAGE: undefined })).toThrow(/SANDBOX_RUNTIME_IMAGE/);
    expect(readBrokerConfig(remoteDocker).runtime).toMatchObject({ pinId: "v2.4.2", port: 4096, healthPath: "/" });
    expect(readBrokerConfig({ ...remoteDocker, SANDBOX_RUNTIME_PIN: "custom" }).runtime.pinId).toBe("custom");
  });

  it("parses the docker path map and rejects relative entries", () => {
    expect(
      readBrokerConfig({ ...remoteDocker, SANDBOX_DOCKER_PATH_MAP: "/research=/data/innoscale/research/" }).docker.pathMap,
    ).toEqual([{ from: "/research", to: "/data/innoscale/research" }]);
    expect(() => readBrokerConfig({ ...remoteDocker, SANDBOX_DOCKER_PATH_MAP: "research=/x" })).toThrow(SandboxConfigError);
    expect(
      readBrokerConfig({ ...remoteDocker, SANDBOX_DOCKER_PATH_MAP: "/research=D:\\InnoScale\\workspace" }).docker.pathMap,
    ).toEqual([{ from: "/research", to: "D:/InnoScale/workspace" }]);
  });

  it("rejects malformed numbers", () => {
    expect(() => readBrokerConfig({ SANDBOX_IDLE_TTL_SEC: "soon" })).toThrow(SandboxConfigError);
  });
});

describe("pinFromImage", () => {
  it("reads the pin from innoscale-opencode-runtime tags only", () => {
    expect(pinFromImage("innoscale-opencode-runtime:v2.4.2")).toBe("v2.4.2");
    expect(pinFromImage("ccr.ccs.tencentyun.com/ns/innoscale-opencode-runtime:abc")).toBe("abc");
    expect(pinFromImage("busybox:1")).toBeNull();
    expect(pinFromImage(undefined)).toBeNull();
  });
});

describe("assertRuntimeEnvAllowed", () => {
  it.each(["DEEPSEEK_API_KEY", "AUTH_SECRET", "COS_SECRET_KEY", "TENCENTCLOUD_SECRET_ID", "DATABASE_URL", "GITHUB_TOKEN", "DB_PASSWORD"])(
    "refuses %s",
    (key) => {
      expect(() => assertRuntimeEnvAllowed({ [key]: "x" })).toThrow(SandboxConfigError);
    },
  );

  it("allows relay credentials and ordinary settings", () => {
    expect(assertRuntimeEnvAllowed({ INNOSCALE_RELAY_TOKEN: "t", TZ: "UTC" })).toEqual({ INNOSCALE_RELAY_TOKEN: "t", TZ: "UTC" });
  });

  it("allows the sandbox's own OpenCode password", () => {
    expect(assertRuntimeEnvAllowed({ OPENCODE_PASSWORD: "pw" })).toEqual({ OPENCODE_PASSWORD: "pw" });
  });

  it("rejects invalid names", () => {
    expect(() => assertRuntimeEnvAllowed({ "bad-name": "x" })).toThrow(SandboxConfigError);
  });
});

describe("resolveTier", () => {
  it("only knows the general tier", () => {
    expect(resolveTier(undefined)).toMatchObject({ cpu: 4, memoryMiB: 8192, diskGiB: 10 });
    expect(() => resolveTier("xlarge")).toThrow(SandboxConfigError);
  });
});

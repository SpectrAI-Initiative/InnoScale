import { describe, expect, it } from "vitest";
import type { Config } from "./config";
import { SandboxCapacityError, SandboxCircuitOpenError, SandboxDisabledError, SandboxProviderError, SandboxQuotaExceededError } from "./broker/errors";
import { l1SyncLimits, retryLaterRefusal, sandboxRuntimeEnv, sandboxWorkdir } from "./deps";

const config = { RELAY_KEY: "relay-key", OPENCODE_PASSWORD: "runtime-password", PORT: 8787 } as Config;

describe("sandboxRuntimeEnv", () => {
  it("passes the Relay credential and password under the runtime image's names and the sidecar's", () => {
    expect(sandboxRuntimeEnv(config, { SANDBOX_RELAY_BASE_URL: "http://10.88.1.5:8787/relay/v1", LLM_MODEL: "deepseek-v4.1-flash" })).toEqual({
      INNOSCALE_RELAY_KEY: "relay-key",
      INNOSCALE_RELAY_API_KEY: "relay-key",
      INNOSCALE_RELAY_BASE_URL: "http://10.88.1.5:8787/relay/v1",
      INNOSCALE_RELAY_MODEL: "deepseek-v4.1-flash",
      OPENCODE_PASSWORD: "runtime-password",
      OPENCODE_SERVER_PASSWORD: "runtime-password",
    });
  });

  it("prefers SANDBOX_RELAY_MODEL and defaults the Relay URL to the compose service", () => {
    expect(sandboxRuntimeEnv(config, { SANDBOX_RELAY_MODEL: "m2", LLM_MODEL: "m1" })).toMatchObject({
      INNOSCALE_RELAY_MODEL: "m2",
      INNOSCALE_RELAY_BASE_URL: "http://api:8787/relay/v1",
    });
  });

  it("sends no Relay variables without a Relay key, and no model when none is configured", () => {
    expect(sandboxRuntimeEnv({ PORT: 8787 } as Config, {})).toEqual({});
    expect(sandboxRuntimeEnv({ ...config, OPENCODE_PASSWORD: undefined } as Config, {})).not.toHaveProperty("INNOSCALE_RELAY_MODEL");
  });
});

describe("sandboxWorkdir", () => {
  it("asks OpenCode for the mounted workspace in docker and AGS sandboxes", () => {
    expect(sandboxWorkdir("docker")).toBe("/workspace");
    expect(sandboxWorkdir("ags")).toBe("/workspace");
  });

  it("keeps the binding's directory for providers that do not mount it", () => {
    expect(sandboxWorkdir("cvm")).toBeUndefined();
  });
});

describe("retryLaterRefusal", () => {
  it("answers platform capacity, an open circuit and disabled sandboxes with a readable 503", () => {
    expect(retryLaterRefusal(new SandboxCapacityError())).toEqual({
      status: 503,
      body: { error: "No sandbox capacity is available right now. Try again shortly.", code: "sandbox_capacity" },
    });
    expect(retryLaterRefusal(new SandboxCircuitOpenError(30))?.body.code).toBe("sandbox_circuit_open");
    expect(retryLaterRefusal(new SandboxDisabledError())?.body.code).toBe("sandbox_disabled");
  });

  it("leaves other failures to fail loudly", () => {
    expect(retryLaterRefusal(new SandboxProviderError("boom"))).toBeNull();
    expect(retryLaterRefusal(new SandboxQuotaExceededError(2, []))).toBeNull();
    expect(retryLaterRefusal(new Error("plain"))).toBeNull();
  });
});

describe("l1SyncLimits", () => {
  it("keeps the export defaults unless a positive integer is configured", () => {
    expect(l1SyncLimits({})).toEqual({});
    expect(l1SyncLimits({ L1_SYNC_PAGE_LIMIT: "1", L1_SYNC_MAX_PAGES: "3", L1_SYNC_BUDGET_MS: "abc" })).toEqual({ pageLimit: 1, maxPagesPerSession: 3 });
    expect(l1SyncLimits({ L1_SYNC_PAGE_LIMIT: "0", L1_SYNC_MAX_PAGES: "-2" })).toEqual({});
  });
});

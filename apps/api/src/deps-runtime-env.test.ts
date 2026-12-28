import { describe, expect, it } from "vitest";
import type { Config } from "./config";
import { SandboxCapacityError, SandboxCheckpointError, SandboxCircuitOpenError, SandboxConfigError, SandboxDisabledError, SandboxProviderError, SandboxQuotaExceededError } from "./broker/errors";
import { activeSessionNames, activeSessionIds, controlPlaneRoute, l1SyncLimits, retryLaterRefusal, sandboxErrorRefusal, sandboxRuntimeEnv, sandboxWorkdir } from "./deps";

const config = { RELAY_KEY: "relay-key", OPENCODE_PASSWORD: "runtime-password", PORT: 8787 } as Config;

describe("sandboxRuntimeEnv", () => {
  it("tells the sandbox where the Relay is and which model to ask for, and carries no secret", () => {
    const env = sandboxRuntimeEnv(config, { SANDBOX_RELAY_BASE_URL: "http://10.88.1.5:8787/relay/v1", LLM_MODEL: "deepseek-v4.1-flash" });
    expect(env).toEqual({
      INNOSCALE_RELAY_BASE_URL: "http://10.88.1.5:8787/relay/v1",
      INNOSCALE_RELAY_MODEL: "deepseek-v4.1-flash",
    });
    expect(Object.values(env)).not.toContain("relay-key");
    expect(Object.values(env)).not.toContain("runtime-password");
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

  it("names the agent the runtime starts with, and sends nothing when none is configured", () => {
    // Without it the image starts its evaluation agent, which denies skills.
    expect(sandboxRuntimeEnv(config, {})).not.toHaveProperty("INNOSCALE_DEFAULT_AGENT");
    expect(sandboxRuntimeEnv({ PORT: 8787 } as Config, { SANDBOX_DEFAULT_AGENT: " bioresearch " })).toEqual({
      INNOSCALE_DEFAULT_AGENT: "bioresearch",
    });
    expect(() => sandboxRuntimeEnv(config, { SANDBOX_DEFAULT_AGENT: "bioresearch; rm -rf /" })).toThrow(SandboxConfigError);
    expect(() => sandboxRuntimeEnv(config, { SANDBOX_DEFAULT_AGENT: "x".repeat(65) })).toThrow(SandboxConfigError);
  });
});

describe("controlPlaneRoute", () => {
  // Every environment has to say where its own Relay is, because a remote
  // sandbox cannot resolve the compose service name. Making it say the same
  // host twice more, for SCP and for search, is what left the parallel
  // pre-production hosts with no search configuration at all: three variables
  // to copy, and the copy was simply never made.
  const scpConfig = { ...config, SCP_HUB_API_KEY: "hub" } as Config;

  it("puts search and SCP on the origin the Relay was given", () => {
    const env = { SANDBOX_RELAY_BASE_URL: "http://172.17.16.6:8787/relay/v1" };
    expect(controlPlaneRoute(config, env, "search/v1")).toBe("http://172.17.16.6:8787/search/v1");
    expect(controlPlaneRoute(config, env, "scp/v1")).toBe("http://172.17.16.6:8787/scp/v1");
    expect(sandboxRuntimeEnv(scpConfig, env)).toMatchObject({
      INNOSCALE_SCP_BASE_URL: "http://172.17.16.6:8787/scp/v1",
    });
  });

  it("keeps an explicit address, for a deployment that really does split them", () => {
    expect(
      sandboxRuntimeEnv(scpConfig, {
        SANDBOX_RELAY_BASE_URL: "http://172.17.16.6:8787/relay/v1",
        SANDBOX_SCP_BASE_URL: "http://10.0.0.9:9000/scp/v1",
      }),
    ).toMatchObject({ INNOSCALE_SCP_BASE_URL: "http://10.0.0.9:9000/scp/v1" });
  });

  it("falls back to the compose service when there is no Relay address, or it is not a URL", () => {
    expect(controlPlaneRoute(config, {}, "search/v1")).toBe("http://api:8787/search/v1");
    expect(controlPlaneRoute(config, { SANDBOX_RELAY_BASE_URL: "172.17.16.6:8787" }, "scp/v1")).toBe(
      "http://api:8787/scp/v1",
    );
  });
});

describe("activeSessionIds", () => {
  it("reads the running sessions from the object the runtime answers, with a session id as each key", () => {
    expect(Array.from(activeSessionIds({ ses_a: { type: "running" }, ses_b: { type: "running" } })!)).toEqual(["ses_a", "ses_b"]);
    expect(activeSessionIds({})!.size).toBe(0);
    // An empty list means the same as an empty object.
    expect(activeSessionIds([])!.size).toBe(0);
    expect(Array.from(activeSessionIds(["ses_a", "ses_b"])!)).toEqual(["ses_a", "ses_b"]);
  });

  it("names no session when the answer is of a shape that was never seen", () => {
    expect(activeSessionIds("ses_a")).toBeNull();
    expect(activeSessionIds(null)).toBeNull();
    expect(activeSessionIds([{ id: "ses_a" }])).toBeNull();
    expect(activeSessionIds(["ses_a", 7])).toBeNull();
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

describe("sandboxErrorRefusal", () => {
  it("sends the checkpoint failure, its code, and the provider cause", () => {
    const error = new SandboxCheckpointError(
      "The sandbox was kept because its checkpoint failed.",
      new Error("CreateSandboxSnapshot failed: LimitExceeded.SandboxSnapshot: Current: 10, Max: 10"),
    );
    expect(sandboxErrorRefusal(error)).toEqual({
      status: 409,
      body: {
        error: "The sandbox was kept because its checkpoint failed.: CreateSandboxSnapshot failed: LimitExceeded.SandboxSnapshot: Current: 10, Max: 10",
        code: "sandbox_checkpoint_failed",
      },
    });
  });

  it("keeps a provider failure's own status instead of turning it into a 500", () => {
    expect(sandboxErrorRefusal(new SandboxProviderError("The sandbox stopped responding. Try again."))).toEqual({
      status: 502,
      body: { error: "The sandbox stopped responding. Try again.", code: "sandbox_provider_error" },
    });
    expect(sandboxErrorRefusal(new Error("plain"))).toBeNull();
  });
});

describe("l1SyncLimits", () => {
  it("keeps the export defaults unless a positive integer is configured", () => {
    expect(l1SyncLimits({})).toEqual({});
    expect(l1SyncLimits({ L1_SYNC_PAGE_LIMIT: "1", L1_SYNC_MAX_PAGES: "3", L1_SYNC_BUDGET_MS: "abc" })).toEqual({ pageLimit: 1, maxPagesPerSession: 3 });
    expect(l1SyncLimits({ L1_SYNC_PAGE_LIMIT: "0", L1_SYNC_MAX_PAGES: "-2" })).toEqual({});
  });
});

describe("activeSessionNames", () => {
  it("names the sessions holding the slots, across the user's workspaces", async () => {
    const names = await activeSessionNames({
      sessionIds: ["s1", "s2"],
      sandboxes: async () => [
        { sessionId: "s1", workspaceId: "w1" },
        { sessionId: "s2", workspaceId: "w2" },
        { sessionId: "s3", workspaceId: "w3" },
      ],
      listSessions: async (workspaceId) =>
        ({ w1: [{ id: "s1", name: "Agent 1" }, { id: "x", name: "other" }], w2: [{ id: "s2", name: "论文复现" }] })[workspaceId] ?? [],
    });
    expect(Object.fromEntries(names)).toEqual({ s1: "Agent 1", s2: "论文复现" });
  });

  it("leaves a name out when its workspace cannot be read, and never throws", async () => {
    const names = await activeSessionNames({
      sessionIds: ["s1", "s2"],
      sandboxes: async () => [{ sessionId: "s1", workspaceId: "w1" }, { sessionId: "s2", workspaceId: "w2" }],
      listSessions: async (workspaceId) => {
        if (workspaceId === "w1") throw new Error("COS down");
        return [{ id: "s2", name: "Agent 2" }];
      },
    });
    expect(Object.fromEntries(names)).toEqual({ s2: "Agent 2" });
    expect((await activeSessionNames({ sessionIds: ["s1"], sandboxes: async () => { throw new Error("db"); }, listSessions: async () => [] })).size).toBe(0);
  });
});

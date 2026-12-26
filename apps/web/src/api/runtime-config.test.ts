import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./http";
import {
  RUNTIME_CONFIG_PATH,
  buildRuntimeConfig,
  getAgentRuntimeConfig,
  loadRuntimeConfig,
  mergeRuntimeConfig,
  resetAgentRuntimeConfigForTests,
} from "./runtime-config";

describe("buildRuntimeConfig", () => {
  it("defaults to opencode after I7", () => {
    const config = buildRuntimeConfig({});
    expect(config).toMatchObject({
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/opencode",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: null,
      source: "build",
      warning: null,
    });
  });

  it("reads the build-time switch and rejects unknown values", () => {
    expect(buildRuntimeConfig({ VITE_AGENT_RUNTIME: "opencode" }).agentRuntime).toBe("opencode");
    expect(buildRuntimeConfig({ VITE_AGENT_RUNTIME: "legacy" }).agentRuntime).toBe("opencode");
    expect(buildRuntimeConfig({ VITE_AGENT_RUNTIME: "something-else" }).agentRuntime).toBe("opencode");
  });

  it("refuses URLs that would point the browser at another origin", () => {
    const config = buildRuntimeConfig({
      VITE_OPENCODE_GATEWAY_URL: "https://sandbox.internal:4096",
      VITE_OPENCODE_APP_BASE_URL: "//evil.example/app",
    });
    expect(config.opencodeGatewayBaseUrl).toBe("/api/opencode");
    expect(config.opencodeAppBaseUrl).toBe("/opencode-app");

    const slashed = buildRuntimeConfig({
      VITE_OPENCODE_GATEWAY_URL: "/\\evil.example/api",
      VITE_OPENCODE_APP_BASE_URL: "/\\evil.example/app",
    });
    expect(slashed.opencodeGatewayBaseUrl).toBe("/api/opencode");
    expect(slashed.opencodeAppBaseUrl).toBe("/opencode-app");
  });
});

describe("mergeRuntimeConfig", () => {
  const build = buildRuntimeConfig({});

  it("applies the fields the control plane provides", () => {
    const merged = mergeRuntimeConfig(build, {
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/gateway/",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: "v2.4.2",
    });
    expect(merged).toMatchObject({
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/gateway",
      activePin: "v2.4.2",
      source: "control-plane",
    });
  });

  it("keeps build values for fields that are missing or invalid", () => {
    const merged = mergeRuntimeConfig(build, { agentRuntime: "bogus", opencodeGatewayBaseUrl: "http://evil.example" });
    expect(merged.agentRuntime).toBe("opencode");
    expect(merged.opencodeGatewayBaseUrl).toBe("/api/opencode");
    expect(merged.activePin).toBeNull();
  });
});

describe("loadRuntimeConfig", () => {
  it("uses the control plane config when it is there", async () => {
    const request = async () => ({ agentRuntime: "opencode", activePin: "v2.4.2" });
    const config = await loadRuntimeConfig(request);
    expect(config).toMatchObject({ agentRuntime: "opencode", activePin: "v2.4.2", source: "control-plane" });
  });

  it("falls back to build values without a warning while the endpoint does not exist", async () => {
    const request = async () => {
      throw new ApiError(404, "Not Found", { path: RUNTIME_CONFIG_PATH });
    };
    const config = await loadRuntimeConfig(request);
    expect(config).toMatchObject({ source: "build", warning: null, agentRuntime: "opencode" });
  });

  it("keeps the app usable but says so when the endpoint fails unexpectedly", async () => {
    const request = async () => {
      throw new ApiError(503, "Control plane restarting");
    };
    const config = await loadRuntimeConfig(request);
    expect(config.source).toBe("build");
    expect(config.warning).toContain("Control plane restarting");
  });
});

describe("getAgentRuntimeConfig", () => {
  afterEach(() => {
    resetAgentRuntimeConfigForTests();
    vi.unstubAllGlobals();
  });

  it("retries after an initial 401 once the user signs in", async () => {
    let signedIn = false;
    const fetchMock = vi.fn(async () => {
      if (!signedIn) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ agentRuntime: "opencode", activePin: "v2.4.3" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const beforeLogin = await getAgentRuntimeConfig();
    expect(beforeLogin.source).toBe("build");
    expect(beforeLogin.warning).toBeTruthy();

    signedIn = true;
    const afterLogin = await getAgentRuntimeConfig();
    expect(afterLogin.source).toBe("control-plane");
    expect(afterLogin.activePin).toBe("v2.4.3");
  });
});

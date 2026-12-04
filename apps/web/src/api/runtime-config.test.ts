import { describe, expect, it } from "vitest";
import { ApiError } from "./http";
import {
  RUNTIME_CONFIG_PATH,
  buildRuntimeConfig,
  loadRuntimeConfig,
  mergeRuntimeConfig,
} from "./runtime-config";

describe("buildRuntimeConfig", () => {
  it("defaults to the legacy runtime until gate I4", () => {
    const config = buildRuntimeConfig({});
    expect(config).toMatchObject({
      agentRuntime: "legacy",
      opencodeGatewayBaseUrl: "/api/opencode",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: null,
      legacyAppUrl: null,
      source: "build",
      warning: null,
    });
  });

  it("reads the build-time switch and rejects unknown values", () => {
    expect(buildRuntimeConfig({ VITE_AGENT_RUNTIME: "opencode" }).agentRuntime).toBe("opencode");
    expect(buildRuntimeConfig({ VITE_AGENT_RUNTIME: "something-else" }).agentRuntime).toBe("legacy");
  });

  it("refuses URLs that would point the browser at another origin", () => {
    const config = buildRuntimeConfig({
      VITE_OPENCODE_GATEWAY_URL: "https://sandbox.internal:4096",
      VITE_OPENCODE_APP_BASE_URL: "//evil.example/app",
    });
    expect(config.opencodeGatewayBaseUrl).toBe("/api/opencode");
    expect(config.opencodeAppBaseUrl).toBe("/opencode-app");

    // The browser reads a backslash as a slash, so this is the same trick with another character.
    const slashed = buildRuntimeConfig({
      VITE_OPENCODE_GATEWAY_URL: "/\\evil.example/api",
      VITE_OPENCODE_APP_BASE_URL: "/\\evil.example/app",
    });
    expect(slashed.opencodeGatewayBaseUrl).toBe("/api/opencode");
    expect(slashed.opencodeAppBaseUrl).toBe("/opencode-app");
  });

  it("takes the legacy app link only as a path or an http(s) URL, since it is written into an href", () => {
    expect(buildRuntimeConfig({ VITE_LEGACY_APP_URL: "https://legacy.innoscale.cn" }).legacyAppUrl).toBe("https://legacy.innoscale.cn");
    expect(buildRuntimeConfig({ VITE_LEGACY_APP_URL: "/legacy" }).legacyAppUrl).toBe("/legacy");
    expect(buildRuntimeConfig({ VITE_LEGACY_APP_URL: "javascript:alert(1)" }).legacyAppUrl).toBeNull();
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
      legacyAppUrl: "https://legacy.innoscale.cn",
    });
    expect(merged).toMatchObject({
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/gateway",
      activePin: "v2.4.2",
      legacyAppUrl: "https://legacy.innoscale.cn",
      source: "control-plane",
    });
  });

  it("keeps build values for fields that are missing or invalid", () => {
    const merged = mergeRuntimeConfig(build, { agentRuntime: "bogus", opencodeGatewayBaseUrl: "http://evil.example" });
    expect(merged.agentRuntime).toBe("legacy");
    expect(merged.opencodeGatewayBaseUrl).toBe("/api/opencode");
    expect(merged.activePin).toBeNull();
  });

  it.each([
    ["script", "javascript:alert(1)"],
    ["another protocol", "data:text/html,<script>alert(1)</script>"],
    ["another origin written as a path", "//evil.example/legacy"],
    ["the same with a backslash", "/\\evil.example/legacy"],
    ["a header or attribute break", "/legacy\u001f\nx"],
    ["a URL that is not http(s)", "ftp://legacy.innoscale.cn"],
  ])("does not take a legacy app link from the control plane that is %s", (_case, legacyAppUrl) => {
    expect(mergeRuntimeConfig(build, { legacyAppUrl }).legacyAppUrl).toBeNull();
    expect(mergeRuntimeConfig({ ...build, legacyAppUrl: "/legacy" }, { legacyAppUrl }).legacyAppUrl).toBe("/legacy");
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
    expect(config).toMatchObject({ source: "build", warning: null, agentRuntime: "legacy" });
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

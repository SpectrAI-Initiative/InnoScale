import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

describe("loadConfig", () => {
  it("starts as the legacy runtime with local defaults", () => {
    const config = loadConfig({});

    expect(config).toMatchObject({
      HOST: "0.0.0.0",
      PORT: 8787,
      AGENT_RUNTIME: "legacy",
      OPENCODE_BASE_URL: "http://opencode:4096",
      OPENCODE_RUNTIME_ID: "sidecar-local",
      OPENCODE_RUNTIME_PIN: "2.1.4",
      OPENCODE_PROVIDER_ID: "innoscale",
      RELAY_UPSTREAM_BASE_URL: "https://tokenhub.tencentmaas.com/v1",
    });
  });

  it("reuses the provider key and base URL the app already has", () => {
    const config = loadConfig({
      DEEPSEEK_API_KEY: "sk-existing",
      DEEPSEEK_BASE_URL: "https://gateway.example/v1",
    });

    expect(config.RELAY_UPSTREAM_API_KEY).toBe("sk-existing");
    expect(config.RELAY_UPSTREAM_BASE_URL).toBe("https://gateway.example/v1");
  });

  it("treats blank provider settings as unset, like the Next app does", () => {
    const config = loadConfig({ DEEPSEEK_API_KEY: "", DEEPSEEK_BASE_URL: "", RELAY_MODEL_MAP: "" });

    expect(config.RELAY_UPSTREAM_API_KEY).toBeUndefined();
    expect(config.RELAY_UPSTREAM_BASE_URL).toBe("https://tokenhub.tencentmaas.com/v1");
    expect(config.AGENT_RUNTIME).toBe("legacy");
  });

  it("refuses the opencode runtime without its relay and runtime secrets", () => {
    expect(() => loadConfig({ AGENT_RUNTIME: "opencode" })).toThrow(
      /OPENCODE_PASSWORD is required when AGENT_RUNTIME=opencode.*RELAY_KEY is required.*RELAY_UPSTREAM_API_KEY is required/,
    );
  });

  it("accepts the opencode runtime once every secret is present", () => {
    const config = loadConfig({
      AGENT_RUNTIME: "opencode",
      OPENCODE_PASSWORD: "runtime-password",
      RELAY_KEY: "relay-key",
      DEEPSEEK_API_KEY: "sk-existing",
    });

    expect(config.AGENT_RUNTIME).toBe("opencode");
    expect(config.RELAY_KEY).toBe("relay-key");
  });

  it("rejects unknown runtime values instead of guessing", () => {
    expect(() => loadConfig({ AGENT_RUNTIME: "opencode-latest" })).toThrow(/AGENT_RUNTIME/);
  });
});

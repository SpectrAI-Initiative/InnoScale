import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const required = {
  OPENCODE_PASSWORD: "runtime-password",
  RELAY_KEY: "relay-key",
  DEEPSEEK_API_KEY: "sk-existing",
};

describe("loadConfig", () => {
  it("defaults to opencode and requires runtime secrets", () => {
    expect(() => loadConfig({})).toThrow(
      /OPENCODE_PASSWORD is required when AGENT_RUNTIME=opencode.*RELAY_KEY is required.*RELAY_UPSTREAM_API_KEY is required/,
    );
  });

  it("reuses the provider key and base URL the app already has", () => {
    const config = loadConfig({
      ...required,
      DEEPSEEK_BASE_URL: "https://gateway.example/v1",
    });

    expect(config.RELAY_UPSTREAM_API_KEY).toBe("sk-existing");
    expect(config.RELAY_UPSTREAM_BASE_URL).toBe("https://gateway.example/v1");
  });

  it("treats blank provider settings as unset, like the Next app does", () => {
    const config = loadConfig({
      ...required,
      DEEPSEEK_API_KEY: "sk-existing",
      DEEPSEEK_BASE_URL: "",
      RELAY_MODEL_MAP: "",
    });

    expect(config.RELAY_UPSTREAM_API_KEY).toBe("sk-existing");
    expect(config.RELAY_UPSTREAM_BASE_URL).toBe("https://tokenhub.tencentmaas.com/v1");
    expect(config.AGENT_RUNTIME).toBe("opencode");
  });

  it("accepts the opencode runtime once every secret is present", () => {
    const config = loadConfig({
      AGENT_RUNTIME: "opencode",
      ...required,
    });

    expect(config).toMatchObject({
      HOST: "0.0.0.0",
      PORT: 8787,
      AGENT_RUNTIME: "opencode",
      OPENCODE_BASE_URL: "http://opencode:4096",
      OPENCODE_SANDBOX_ID: "static-sidecar",
      OPENCODE_RUNTIME_PIN: "2.4.3",
      RELAY_KEY: "relay-key",
    });
  });

  it("rejects legacy and unknown runtime values instead of guessing", () => {
    expect(() => loadConfig({ AGENT_RUNTIME: "legacy", ...required })).toThrow(/AGENT_RUNTIME/);
    expect(() => loadConfig({ AGENT_RUNTIME: "opencode-latest", ...required })).toThrow(/AGENT_RUNTIME/);
  });
});

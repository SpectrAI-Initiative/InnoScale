import { describe, expect, it } from "vitest";

import { assertRuntimeEnvAllowed } from "./config";

const allowed = (key: string) => {
  try {
    assertRuntimeEnvAllowed({ [key]: "x" });
    return true;
  } catch {
    return false;
  }
};

describe("assertRuntimeEnvAllowed", () => {
  it("passes everything the control plane actually sends a sandbox", () => {
    for (const key of [
      "INNOSCALE_ENVD",
      "INNOSCALE_DEFAULT_AGENT",
      "INNOSCALE_RELAY_BASE_URL",
      "INNOSCALE_RELAY_MODEL",
      "INNOSCALE_RELAY_API_KEY",
      "INNOSCALE_SCP_BASE_URL",
      "OPENCODE_PASSWORD",
      "OPENCODE_SERVER_PASSWORD",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
    ]) {
      expect(allowed(key), key).toBe(true);
    }
  });

  it("passes what the bio17 spec plans to send", () => {
    // A search gateway address carries no credential, and a public key is
    // non-secret by construction.
    expect(allowed("INNOSCALE_SEARCH_URL")).toBe(true);
    expect(allowed("INNOSCALE_TICKET_PUBLIC_KEY")).toBe(true);
  });

  it("refuses the permanent CAM credentials the bio17 spec names", () => {
    // Both of these passed the end-anchored check: one ends in _ID, the other
    // in _KEY, and neither carries the TENCENTCLOUD_ prefix.
    expect(allowed("TENCENT_WSA_SECRET_ID")).toBe(false);
    expect(allowed("TENCENT_WSA_SECRET_KEY")).toBe(false);
    expect(allowed("TENCENT_WSA_API_KEY")).toBe(false);
    expect(allowed("TENCENTCLOUD_SECRET_ID")).toBe(false);
    expect(allowed("TENCENTCLOUD_SECRET_KEY")).toBe(false);
  });

  it("refuses upstream keys however they are spelled", () => {
    for (const key of [
      "SCP_HUB_API_KEY",
      "SCP_HUB_KEY",
      "DEEPSEEK_KEY",
      "OPENAI_APIKEY",
      "NCBI_API_KEY",
      "GITHUB_PAT",
      "DATABASE_URL",
      "COS_SECRET_ID",
      "AWS_ACCESS_KEY_ID",
      "SOME_PRIVATE_KEY_PEM",
    ]) {
      expect(allowed(key), key).toBe(false);
    }
  });

  it("does not mistake an ordinary name for a credential", () => {
    for (const key of ["SANDBOX_TASK", "RUN_TASK", "INNOSCALE_TICKET_ISSUER"]) {
      expect(allowed(key), key).toBe(true);
    }
  });
});

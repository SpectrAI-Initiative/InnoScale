import { describe, expect, it } from "vitest";

import { assertRuntimeEnvAllowed } from "./config";

/**
 * The gate is why the SCP key could never have been "just injected" into a
 * sandbox: SCP_HUB_API_KEY ends in _API_KEY, so passing it would throw. The
 * proxy address carries no secret and is allowed through.
 */
describe("the sandbox env gate and the SCP proxy", () => {
  it("lets the proxy address through", () => {
    const out = assertRuntimeEnvAllowed({ INNOSCALE_SCP_BASE_URL: "http://api:8787/scp/v1" });
    expect(out.INNOSCALE_SCP_BASE_URL).toBe("http://api:8787/scp/v1");
  });

  it("refuses the Hub key itself", () => {
    expect(() => assertRuntimeEnvAllowed({ SCP_HUB_API_KEY: "sk-whatever" })).toThrow(
      /looks like a platform secret/,
    );
  });
});

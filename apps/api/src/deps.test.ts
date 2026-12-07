import { describe, expect, it } from "vitest";
import { passwordForSandbox } from "./deps";

describe("passwordForSandbox", () => {
  it("uses the password the sandbox was started with", async () => {
    const broker = { runtimePassword: async () => "baked" };
    await expect(passwordForSandbox(broker, "innoscale-sbx_a", "rotated")).resolves.toBe("baked");
  });

  it("keeps the process password when the sandbox has none or cannot be read", async () => {
    await expect(passwordForSandbox({ runtimePassword: async () => null }, "innoscale-sbx_a", "current")).resolves.toBe(
      "current",
    );
    await expect(passwordForSandbox({ runtimePassword: async () => "" }, "innoscale-sbx_a", "current")).resolves.toBe(
      "current",
    );
    await expect(
      passwordForSandbox(
        {
          runtimePassword: async () => {
            throw new Error("docker inspect failed");
          },
        },
        "innoscale-sbx_a",
        "current",
      ),
    ).resolves.toBe("current");
    await expect(passwordForSandbox({ runtimePassword: async () => "baked" }, null, "current")).resolves.toBe("current");
  });
});

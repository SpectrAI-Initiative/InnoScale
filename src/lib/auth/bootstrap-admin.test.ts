import type { Pool } from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { bootstrapAdministrator } from "./bootstrap-admin";

describe("bootstrapAdministrator", () => {
  const unusedPool = {
    getConnection: () => {
      throw new Error("should not connect");
    },
  } as unknown as Pool;

  it("is disabled in favor of Keycloak-managed identity", async () => {
    await expect(bootstrapAdministrator(unusedPool, {
      email: "admin@innoscale.local",
      name: "Administrator",
      password: "a-long-test-password",
    })).rejects.toThrow(/Keycloak/i);
  });
});

import { afterEach, expect, it, vi } from "vitest";
import { createMysqlOidcRepository } from "./mysql-repository";

afterEach(() => vi.unstubAllEnvs());

it.each(["admin", "user"])("local Keycloak cannot claim an existing Daily %s by verified email", async (role) => {
  vi.stubEnv("CONTROL_PLANE_ENV", "local");
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("FROM oidc_identities")) return [[]];
    if (sql.includes("FROM users WHERE email")) {
      return [[{ id: "existing", role, is_active: 1, name: "Test", password_hash: "oidc-only" }]];
    }
    throw new Error("Unexpected write");
  });
  const connection = { query, beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn() };
  const repo = createMysqlOidcRepository({ getConnection: async () => connection });
  await expect(repo.resolve({
    issuer: "http://127.0.0.1:3000/auth/realms/innoscale", subject: "new-local-subject",
    email: "test@example.invalid", emailVerified: true, name: "",
  })).rejects.toThrow("automatic linking is disabled");
  expect(connection.rollback).toHaveBeenCalledOnce();
  expect(connection.commit).not.toHaveBeenCalled();
});

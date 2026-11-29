import type { Pool } from "mysql2/promise";

export interface BootstrapAdminInput {
  email: string;
  name: string;
  password: string;
}

export type BootstrapAdminResult =
  | { status: "created"; email: string }
  | { status: "existing"; email: string };

/**
 * Local password administrator bootstrap is removed. Identity is hosted by
 * Keycloak; promote a business user to admin after their first OIDC login.
 */
export async function bootstrapAdministrator(
  _pool: Pool,
  _input: BootstrapAdminInput,
): Promise<BootstrapAdminResult> {
  throw new Error(
    "bootstrap-admin is disabled. Create the account in Keycloak, sign in once, then promote the user in /admin/users.",
  );
}

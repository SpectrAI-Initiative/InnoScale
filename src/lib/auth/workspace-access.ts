import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { workspaces } from "@/lib/db/schema";
import { canonicalizePath, isPathWithinRoot } from "@/lib/files/canonical-path";
import type { AuthContext } from "@/types/auth";
import { isAuthDisabled } from "./mode";

/**
 * Workspace-access primitives that do not depend on Next.
 * `ownership.ts` wraps them for Next routes; the control plane (`apps/api`)
 * calls them directly with the same rules.
 */

// Administration is separate from personal workspace and conversation access.
export function ownedWorkspaceFilter(auth: AuthContext) {
  if (isAuthDisabled()) {
    return undefined;
  }

  return eq(workspaces.ownerUserId, auth.user.id);
}

/** Owner written on a new row. Auth-disabled mode keeps the historical null owner. */
export function getOwnerUserIdForWrite(auth: AuthContext): string | null {
  return isAuthDisabled() ? null : auth.user.id;
}

/** Whether `auth` may use a row owned by `ownerUserId` (null owner included). */
export function canAccessOwner(auth: AuthContext, ownerUserId: string | null): boolean {
  if (isAuthDisabled()) {
    return true;
  }

  return ownerUserId === auth.user.id;
}

/** The workspace row when the user may access it, otherwise null. */
export async function findOwnedWorkspace(
  auth: AuthContext,
  workspaceId: string,
): Promise<typeof workspaces.$inferSelect | null> {
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), ownedWorkspaceFilter(auth)))
    .limit(1);

  return workspace ?? null;
}

export type WorkspacePathsCheck =
  | { ok: true; canonicalPaths: string[] }
  | { ok: false };

/**
 * Every target path must resolve inside the folder of a workspace the user
 * can access. Returns the canonical paths on success.
 */
export async function checkWorkspacePathsAccess(
  auth: AuthContext,
  targetPaths: string[],
): Promise<WorkspacePathsCheck> {
  let canonicalPaths: string[];
  try {
    canonicalPaths = targetPaths.map(canonicalizePath);
  } catch {
    return { ok: false };
  }

  const rows = await db
    .select({ folderPath: workspaces.folderPath })
    .from(workspaces)
    .where(ownedWorkspaceFilter(auth));

  const allowed = canonicalPaths.every((targetPath) =>
    rows.some((row) => {
      try {
        return isPathWithinRoot(targetPath, canonicalizePath(row.folderPath));
      } catch {
        return false;
      }
    }),
  );

  if (!allowed) {
    return { ok: false };
  }

  return { ok: true, canonicalPaths };
}

import { NextRequest, NextResponse } from "next/server";
import { and, count, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  hfDatasets,
  oidcIdentities,
  scheduledTasks,
  skills,
  userSessions,
  users,
  workspaces,
} from "@/lib/db/schema";
import { deleteOneIdIdentity } from "@/lib/auth/oidc/delete-identity";
import { requireAdmin } from "@/lib/auth/server";
import { getSingleAdminState } from "@/lib/auth/admin-policy";
import { isAuthDisabled } from "@/lib/auth/mode";
import { isSingleAdminMode } from "@/lib/auth/policy";
import { jsonError } from "@/lib/api-errors";

const AUTH_DISABLED_USER_MANAGEMENT_ERROR = "User management is disabled when authentication is disabled";

function rejectUserManagementWhenAuthDisabled(): NextResponse | null {
  return isAuthDisabled() ? jsonError(AUTH_DISABLED_USER_MANAGEMENT_ERROR, 403) : null;
}

function publicUserRow(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

async function activeAdminCount(): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(users)
    .where(and(eq(users.role, "admin"), eq(users.isActive, true)));
  return row.count;
}

async function assertNotLastActiveAdmin(targetUserId: string): Promise<NextResponse | null> {
  const [target] = await db
    .select()
    .from(users)
    .where(eq(users.id, targetUserId))
    .limit(1);

  if (!target) {
    return jsonError("User not found", 404);
  }

  if (target.role === "admin" && target.isActive && (await activeAdminCount()) <= 1) {
    return jsonError("Cannot remove the last active administrator", 400);
  }

  return null;
}

async function assertReadySingleAdministrator(
  actorUserId: string,
): Promise<NextResponse | null> {
  if (!isSingleAdminMode()) {
    return null;
  }

  const state = await getSingleAdminState();
  if (state.status !== "ready" || state.adminId !== actorUserId) {
    return jsonError("Single-administrator policy is not ready", 503);
  }

  return null;
}

export async function GET(request: NextRequest) {
  const authDisabledResponse = rejectUserManagementWhenAuthDisabled();
  if (authDisabledResponse) {
    return authDisabledResponse;
  }

  const auth = await requireAdmin(request);
  if (auth instanceof NextResponse) {
    return auth;
  }

  const policyError = await assertReadySingleAdministrator(auth.user.id);
  if (policyError) {
    return policyError;
  }

  const rows = await db.select().from(users);
  return NextResponse.json({
    users: rows.map(publicUserRow),
    singleAdmin: isSingleAdminMode(),
  });
}

export async function POST(request: NextRequest) {
  const authDisabledResponse = rejectUserManagementWhenAuthDisabled();
  if (authDisabledResponse) {
    return authDisabledResponse;
  }

  const auth = await requireAdmin(request);
  if (auth instanceof NextResponse) {
    return auth;
  }

  const policyError = await assertReadySingleAdministrator(auth.user.id);
  if (policyError) {
    return policyError;
  }

  return jsonError(
    "Local user creation is disabled. Accounts are provisioned by Keycloak on first sign-in.",
    403,
  );
}

export async function PATCH(request: NextRequest) {
  const authDisabledResponse = rejectUserManagementWhenAuthDisabled();
  if (authDisabledResponse) {
    return authDisabledResponse;
  }

  const auth = await requireAdmin(request);
  if (auth instanceof NextResponse) {
    return auth;
  }

  const policyError = await assertReadySingleAdministrator(auth.user.id);
  if (policyError) {
    return policyError;
  }

  const body = await request.json();
  const userId = typeof body.userId === "string" ? body.userId : "";
  if (!userId) {
    return jsonError("Missing userId", 400);
  }

  const singleAdmin = isSingleAdminMode();
  if (singleAdmin && Object.prototype.hasOwnProperty.call(body, "role")) {
    return jsonError("Roles cannot be changed in single-administrator mode", 400);
  }
  if (singleAdmin && userId === auth.user.id && body.isActive === false) {
    return jsonError("Cannot disable the sole administrator", 400);
  }

  if (!singleAdmin && ((body.role && body.role !== "admin") || body.isActive === false)) {
    const lastAdminError = await assertNotLastActiveAdmin(userId);
    if (lastAdminError) {
      return lastAdminError;
    }
  }

  const updates: Partial<typeof users.$inferInsert> = {
    updatedAt: new Date().toISOString(),
  };

  if (typeof body.name === "string") {
    updates.name = body.name.trim() || "User";
  }
  if (!singleAdmin && (body.role === "admin" || body.role === "user")) {
    updates.role = body.role;
  }
  if (typeof body.isActive === "boolean") {
    updates.isActive = body.isActive;
  }
  if (Object.prototype.hasOwnProperty.call(body, "password")) {
    return jsonError("Password changes are managed in Keycloak, not in InnoScale.", 403);
  }

  await db.update(users).set(updates).where(eq(users.id, userId));

  if (body.isActive === false) {
    await db
      .update(userSessions)
      .set({ revokedAt: new Date().toISOString() })
      .where(eq(userSessions.userId, userId));
  }

  return NextResponse.json({ success: true });
}

export async function DELETE(request: NextRequest) {
  const authDisabledResponse = rejectUserManagementWhenAuthDisabled();
  if (authDisabledResponse) {
    return authDisabledResponse;
  }

  const auth = await requireAdmin(request);
  if (auth instanceof NextResponse) {
    return auth;
  }

  const policyError = await assertReadySingleAdministrator(auth.user.id);
  if (policyError) {
    return policyError;
  }

  const body = await request.json();
  const userId = typeof body.userId === "string" ? body.userId : "";
  if (!userId) {
    return jsonError("Missing userId", 400);
  }
  if (userId === auth.user.id) {
    return jsonError("Administrators cannot delete their own account", 400);
  }

  if (!isSingleAdminMode()) {
    const lastAdminError = await assertNotLastActiveAdmin(userId);
    if (lastAdminError) {
      return lastAdminError;
    }
  }

  const transferToUserId =
    typeof body.transferToUserId === "string" && body.transferToUserId
      ? body.transferToUserId
      : auth.user.id;

  try {
    await db.transaction(async (tx) => {
      const [target] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
      if (!target) return;
      const identities = await tx.select().from(oidcIdentities).where(eq(oidcIdentities.userId, userId));
      for (const identity of identities) await deleteOneIdIdentity(identity);
      await tx.update(workspaces).set({ ownerUserId: transferToUserId }).where(eq(workspaces.ownerUserId, userId));
      await tx.update(hfDatasets).set({ ownerUserId: transferToUserId }).where(eq(hfDatasets.ownerUserId, userId));
      await tx.update(scheduledTasks).set({ ownerUserId: transferToUserId }).where(eq(scheduledTasks.ownerUserId, userId));
      await tx.update(skills).set({ ownerUserId: transferToUserId }).where(eq(skills.ownerUserId, userId));
      await tx.delete(users).where(eq(users.id, userId));
    });
  } catch {
    return jsonError("无法完成 OneID 和业务用户删除，请核对 OneID 管理配置后重试。", 502);
  }

  return NextResponse.json({ success: true, transferredToUserId: transferToUserId });
}

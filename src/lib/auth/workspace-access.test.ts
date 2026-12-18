import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        // The path check reads all rows; the workspace lookup adds `.limit(1)`.
        where: () => Object.assign([...dbMocks.rows], { limit: async () => dbMocks.rows }),
      }),
    }),
  },
}));

import { canAccessOwner, ownedWorkspaceFilter, checkWorkspacePathsAccess, findOwnedWorkspace } from "./workspace-access";
import type { AuthContext } from "@/types/auth";

const localAuth: AuthContext = {
  user: {
    id: "real-user-id",
    email: "user@example.com",
    name: "Real User",
    role: "user",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  session: { id: "session-id", expiresAt: "2026-02-01T00:00:00.000Z" },
  token: "session-token",
};

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-workspace-access-"));
  temporaryDirectories.push(root);
  return root;
}

afterEach(() => {
  dbMocks.rows = [];
  while (temporaryDirectories.length > 0) {
    fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("ownedWorkspaceFilter", () => {
  it("keeps administrators in their own personal workspaces", () => {
    const admin: AuthContext = { ...localAuth, user: { ...localAuth.user, role: "admin" } };
    expect(ownedWorkspaceFilter(admin)).toEqual(ownedWorkspaceFilter(localAuth));
    expect(canAccessOwner(admin, admin.user.id)).toBe(true);
    expect(canAccessOwner(admin, "other-user")).toBe(false);
    expect(canAccessOwner(admin, null)).toBe(false);
  });

  it("restricts ordinary users to their own workspaces", () => {
    expect(ownedWorkspaceFilter(localAuth)).toBeDefined();
  });
});

describe("findOwnedWorkspace", () => {
  it("returns the selected row", async () => {
    dbMocks.rows = [{ id: "ws-1", ownerUserId: localAuth.user.id }];

    await expect(findOwnedWorkspace(localAuth, "ws-1")).resolves.toEqual(dbMocks.rows[0]);
  });

  it("returns null when nothing is visible to the user", async () => {
    await expect(findOwnedWorkspace(localAuth, "missing")).resolves.toBeNull();
  });
});

describe("checkWorkspacePathsAccess", () => {
  it("allows a path inside an owned workspace folder, even when not created yet", async () => {
    const root = temporaryRoot();
    dbMocks.rows = [{ folderPath: root }];

    const check = await checkWorkspacePathsAccess(localAuth, [path.join(root, "notes", "new.md")]);

    expect(check).toEqual({
      ok: true,
      canonicalPaths: [path.join(fs.realpathSync(root), "notes", "new.md")],
    });
  });

  it("rejects a path outside every owned workspace folder", async () => {
    const root = temporaryRoot();
    const elsewhere = temporaryRoot();
    dbMocks.rows = [{ folderPath: root }];

    const check = await checkWorkspacePathsAccess(localAuth, [path.join(elsewhere, "file.md")]);

    expect(check).toEqual({ ok: false });
  });

  it("rejects when any requested path is denied", async () => {
    const root = temporaryRoot();
    const elsewhere = temporaryRoot();
    dbMocks.rows = [{ folderPath: root }];

    const check = await checkWorkspacePathsAccess(localAuth, [
      path.join(root, "a.md"),
      path.join(elsewhere, "b.md"),
    ]);

    expect(check).toEqual({ ok: false });
  });

  it("rejects relative and null-byte paths", async () => {
    dbMocks.rows = [{ folderPath: os.tmpdir() }];

    await expect(checkWorkspacePathsAccess(localAuth, ["relative/path"])).resolves.toEqual({ ok: false });
    await expect(checkWorkspacePathsAccess(localAuth, [path.join(os.tmpdir(), "a\0b")])).resolves.toEqual({
      ok: false,
    });
  });
});

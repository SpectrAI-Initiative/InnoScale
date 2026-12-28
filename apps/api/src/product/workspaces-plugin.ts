import type { FastifyPluginAsync } from "fastify";
import { count, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  canAccessOwner,
  getOwnerUserIdForWrite,
  ownedWorkspaceFilter,
} from "@/lib/auth/workspace-access";
import { resolveProvisioningPath } from "@/lib/auth/workspace-roots";
import { db, getPool } from "@/lib/db";
import { isUniqueConstraintError } from "@/lib/db/errors";
import { notes, sources, workspaces } from "@/lib/db/schema";
import { isDirectory, pathExists } from "@/lib/files/filesystem";
import { historyOwnerId } from "@/lib/storage/agent-history-types";
import {
  getMysqlAgentSessionDirectory,
  seedWorkspaceDefaultSession,
} from "@/lib/storage/mysql-agent-sessions";
import {
  exceptionStatus,
  objectBody,
  requireUser,
  requireWorkspace,
  sendError,
  type ProductRouteOptions,
} from "./http";

/**
 * Workspace list and record routes.
 */
export const workspacesPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.get("/api/workspaces", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;

      const rows = await db
        .select()
        .from(workspaces)
        .where(ownedWorkspaceFilter(auth))
        .orderBy(desc(workspaces.lastOpenedAt));
      return reply.send(rows);
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to list workspaces");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.post("/api/workspaces", async (request, reply) => {
    try {
      const body = objectBody(request);
      const name = body.name;
      const folderPath = body.folderPath;
      const isGitRepo = body.isGitRepo;
      const gitRemoteUrl = body.gitRemoteUrl;

      if (typeof name !== "string" || !name || typeof folderPath !== "string" || !folderPath) {
        return sendError(reply, 400, "Missing name or folderPath");
      }

      const auth = await requireUser(options, request, reply);
      if (!auth) return;

      let canonicalFolderPath: string;
      try {
        canonicalFolderPath = resolveProvisioningPath(auth, folderPath);
      } catch {
        return sendError(reply, 403, "Path access denied");
      }

      if (!(await pathExists(canonicalFolderPath)) || !(await isDirectory(canonicalFolderPath))) {
        return sendError(reply, 400, "Folder does not exist or is not a directory");
      }

      const existing = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.folderPath, canonicalFolderPath))
        .limit(1);

      const ownerUserId = getOwnerUserIdForWrite(auth);
      const ownedExisting = existing.find((workspace) => (
        ownerUserId === null
          ? canAccessOwner(auth, workspace.ownerUserId)
          : workspace.ownerUserId === ownerUserId
      ));
      if (ownedExisting) {
        await db
          .update(workspaces)
          .set({ lastOpenedAt: new Date().toISOString() })
          .where(eq(workspaces.id, ownedExisting.id));
        return reply.send(ownedExisting);
      }

      if (existing.length > 0) {
        const existingOwner = existing[0].ownerUserId;
        if (existingOwner && existingOwner !== ownerUserId) {
          return sendError(reply, 409, "This folder is already registered to another account");
        }
        if (!existingOwner && auth.user.role === "admin" && ownerUserId !== null) {
          await db
            .update(workspaces)
            .set({ ownerUserId, lastOpenedAt: new Date().toISOString() })
            .where(eq(workspaces.id, existing[0].id));
          return reply.send(existing[0]);
        }
      }

      const id = nanoid();
      const now = new Date().toISOString();
      await db.insert(workspaces).values({
        id,
        ownerUserId,
        name,
        folderPath: canonicalFolderPath,
        isGitRepo: Boolean(isGitRepo),
        gitRemoteUrl: typeof gitRemoteUrl === "string" && gitRemoteUrl ? gitRemoteUrl : null,
        lastOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      const created = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, id))
        .limit(1);
      if (process.env.AGENT_SESSIONS_MYSQL !== "0" && process.env.DATABASE_URL?.trim()) {
        try {
          await seedWorkspaceDefaultSession(
            getMysqlAgentSessionDirectory(getPool()),
            historyOwnerId({ ownerUserId }),
            id,
          );
        } catch {
          // Best effort: listSessions lazily creates the default session on demand.
        }
      }
      return reply.code(201).send(created[0]);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return sendError(reply, 409, "This folder is already registered");
      }
      const failure = exceptionStatus(error, "Failed to create workspace");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.get<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId", async (request, reply) => {
    try {
      const { workspaceId } = request.params;
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;

      const [sourceCount] = await db
        .select({ count: count() })
        .from(sources)
        .where(eq(sources.workspaceId, workspaceId));
      const [noteCount] = await db
        .select({ count: count() })
        .from(notes)
        .where(eq(notes.workspaceId, workspaceId));

      await db
        .update(workspaces)
        .set({ lastOpenedAt: new Date().toISOString() })
        .where(eq(workspaces.id, workspaceId));

      return reply.send({
        ...workspace,
        sourceCount: sourceCount.count,
        noteCount: noteCount.count,
      });
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to get workspace");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.patch<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId", async (request, reply) => {
    try {
      const { workspaceId } = request.params;
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;

      const body = objectBody(request);
      await db
        .update(workspaces)
        .set({
          ...(body as typeof workspaces.$inferInsert),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(workspaces.id, workspaceId));

      const updated = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .limit(1);
      return reply.send(updated[0]);
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to update workspace");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.delete<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId", async (request, reply) => {
    try {
      const { workspaceId } = request.params;
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;

      await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
      if (process.env.AGENT_SESSIONS_MYSQL !== "0" && process.env.DATABASE_URL?.trim()) {
        try {
          await getMysqlAgentSessionDirectory(getPool()).deleteWorkspace(workspaceId);
        } catch {
          // Best effort cleanup of session directory rows.
        }
      }
      return reply.send({ success: true });
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to delete workspace");
      return sendError(reply, failure.status, failure.error);
    }
  });
};

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthContext } from "@/types/auth";
import type { ProductRouteOptions } from "../product/http";
import type { SandboxBroker } from "./broker";
import { SandboxCheckpointError, SandboxError, SandboxNotFoundError } from "./errors";
import type { SandboxEventHub } from "./event-hub";
import type { AppDeps } from "../deps";
import { presentOverview, type HostOverview, type QueuedHostView } from "./host-state";
import type { SandboxQueueDispatcher } from "./queue-dispatcher";
import type { SandboxQueueRecord, SandboxQueueStore } from "./queue-store";

const SSE_DEBOUNCE_MS = 50;
const SSE_HEARTBEAT_MS = 25_000;

export interface SandboxRouteOptions extends ProductRouteOptions {
  broker: SandboxBroker;
  /** Session names for the host overview; ids are shown when absent. */
  sessionNames?: AppDeps["sessionNames"];
  /** Shared control-plane wait queue and dispatcher. */
  queueStore?: SandboxQueueStore;
  queueDispatcher?: SandboxQueueDispatcher;
  /** Live pub/sub event hub for GET /api/sandbox/events SSE. */
  eventHub?: SandboxEventHub;
  resolveWorkspace?: AppDeps["resolveWorkspace"];
  productSessionExists?: AppDeps["productSessionExists"];
  checkEligibility?: AppDeps["checkEligibility"];
}

const enqueueBodySchema = z.object({
  workspaceId: z.string().min(1).max(191),
  sessionId: z.string().min(1).max(191),
  prompt: z.string().nullable().optional(),
  reason: z.enum(["user_quota", "platform_capacity"]).optional(),
});

const patchQueueBodySchema = z.object({
  prompt: z.string(),
  mode: z.enum(["append", "replace"]).optional(),
});

function presentQueueItem(
  item: SandboxQueueRecord,
  allActive: SandboxQueueRecord[],
  userIndex: number,
  userTotal: number,
  name?: string,
): QueuedHostView {
  return {
    productSessionId: item.sessionId,
    workspaceId: item.workspaceId,
    queueId: item.id,
    status: item.status === "queued" ? "queued" : "dispatching",
    cancellable: item.status === "queued" || item.status === "preparing",
    reason: item.reason,
    prompt: item.prompt,
    userPosition: userIndex + 1,
    userTotal,
    aheadCount: allActive.filter((other) => other.seq < item.seq).length,
    createdAt: item.createdAt,
    ...(name ? { name } : {}),
  };
}

async function requireUser(
  options: SandboxRouteOptions,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthContext | null> {
  const auth = await options.authenticate(request);
  if (!auth) {
    await reply.code(401).send({ error: "Unauthorized", code: "unauthorized" });
    return null;
  }
  return auth;
}

function sendSandboxError(reply: FastifyReply, error: unknown) {
  if (error instanceof SandboxNotFoundError) {
    return reply.code(404).send({ error: error.message, code: error.code });
  }
  if (error instanceof SandboxCheckpointError) {
    return reply.code(409).send({ error: error.message, code: error.code });
  }
  if (error instanceof SandboxError) {
    return reply.code(error.httpStatus).send({ error: error.message, code: error.code });
  }
  return reply.code(500).send({ error: "Sandbox request failed", code: "sandbox_error" });
}

/**
 * User-facing sandbox control routes. Release triggers L1 COS sync via
 * Broker `onBeforeRelease` before the instance is destroyed.
 */
export const sandboxRoutesPlugin: FastifyPluginAsync<SandboxRouteOptions> = async (app, options) => {
  const activeSseCleanups = new Set<() => void>();
  app.addHook("onClose", async () => {
    for (const cleanup of [...activeSseCleanups]) cleanup();
    activeSseCleanups.clear();
  });

  async function buildOverviewForUser(auth: AuthContext): Promise<HostOverview> {
    const version = options.eventHub ? options.eventHub.currentVersion() : undefined;
    const records = await options.broker.listForUser(auth.user.id, "account");
    const allQueue = options.queueStore ? await options.queueStore.listActiveAll() : null;
    const userQueue = allQueue ? allQueue.filter((item) => item.userId === auth.user.id) : null;
    let names = new Map<string, string>();
    const sessionRefs = [
      ...records.map((r) => ({ sessionId: r.sessionId, workspaceId: r.workspaceId })),
      ...(userQueue?.map((q) => ({ sessionId: q.sessionId, workspaceId: q.workspaceId })) ?? []),
    ];
    if (options.sessionNames && sessionRefs.length > 0) {
      try {
        names = await options.sessionNames(auth, sessionRefs);
      } catch {
        names = new Map();
      }
    }
    const platform =
      typeof options.broker.platformCapacity === "function"
        ? await options.broker.platformCapacity()
        : undefined;
    const queueViews =
      userQueue && allQueue
        ? userQueue.map((item, idx) =>
            presentQueueItem(item, allQueue, idx, userQueue.length, names.get(item.sessionId)),
          )
        : undefined;
    return presentOverview(records, options.broker.quotaLimit, names, platform, queueViews, version, options.broker.controlPlane);
  }

  function notifyQueueEvent(userId: string, allActive: SandboxQueueRecord[], reason: string) {
    if (!options.eventHub) return;
    const users = new Set<string>([userId]);
    for (const item of allActive) users.add(item.userId);
    options.eventHub.publishUsers(users, reason);
  }

  app.get("/api/sandbox/me", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      const records = await options.broker.listForUser(auth.user.id);
      return reply.send({
        sandboxes: records.map((record) => ({
          sandboxId: record.id,
          sessionId: record.sessionId,
          workspaceId: record.workspaceId,
          status: record.status,
          runtimePin: record.runtimePin,
          lastCheckpointId: record.lastCheckpointId,
          createdAt: record.createdAt,
          readyAt: record.readyAt,
        })),
      });
    } catch (error) {
      return sendSandboxError(reply, error);
    }
  });

  /**
   * The user's hosts as the product shows them: every live host with its
   * 启动中 / 运行中 / 待命中 / 已休眠 state, plus `activeCount / limit`.
   * The rail dots, the host capsule and the quota card all read this one view.
   */
  app.get("/api/sandbox/overview", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      return reply.send(await buildOverviewForUser(auth));
    } catch (error) {
      return sendSandboxError(reply, error);
    }
  });

  /**
   * User-level single SSE stream pushing fresh `HostOverview` snapshots on
   * every broker or queue state transition, replacing high-frequency polling
   * and keeping multiple tabs of the same user in sync within ~50–200ms.
   */
  app.get("/api/sandbox/events", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let closed = false;
    let pushing = false;
    let dirty = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let localSeq = 0;
    let unsubscribe: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSseCleanups.delete(cleanup);
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      unsubscribe?.();
      unsubscribe = null;
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // Ignore write errors on already-aborted sockets.
        }
      }
    };

    const pushOverview = async () => {
      if (closed) return;
      if (pushing) {
        dirty = true;
        return;
      }
      pushing = true;
      try {
        do {
          dirty = false;
          const overview = await buildOverviewForUser(auth);
          if (closed || res.writableEnded) return;
          const eventId = overview.version ?? ++localSeq;
          res.write(`id: ${eventId}\nevent: overview\ndata: ${JSON.stringify(overview)}\n\n`);
        } while (dirty && !closed && !res.writableEnded);
      } catch {
        // Keep the stream open; the next transition or fallback poll recovers.
      } finally {
        pushing = false;
      }
    };

    const schedulePush = () => {
      if (closed) return;
      if (pushing) {
        dirty = true;
        return;
      }
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void pushOverview();
      }, SSE_DEBOUNCE_MS);
    };

    activeSseCleanups.add(cleanup);
    request.raw.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    if (options.eventHub) {
      unsubscribe = options.eventHub.subscribe(auth.user.id, schedulePush);
    }

    heartbeatTimer = setInterval(() => {
      if (closed || res.writableEnded) {
        cleanup();
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        cleanup();
      }
    }, SSE_HEARTBEAT_MS);
    heartbeatTimer.unref?.();

    await pushOverview();
  });

  if (options.queueStore) {
    const queueStore = options.queueStore;

    app.post("/api/sandbox/queue", async (request, reply) => {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const parsed = enqueueBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid queue request", code: "sandbox_bad_request" });
      }
      const { workspaceId, sessionId, prompt, reason: requestedReason } = parsed.data;

      try {
        if (!options.resolveWorkspace || !options.productSessionExists) {
          return reply.code(500).send({ error: "Queue dependencies are not configured", code: "sandbox_error" });
        }
        const workspace = await options.resolveWorkspace(auth, workspaceId);
        if (!workspace) {
          return reply.code(403).send({
            error: "Session or workspace is not available to this account",
            code: "forbidden",
          });
        }
        const exists = await options.productSessionExists({
          ownerUserId: workspace.ownerUserId,
          workspaceId,
          productSessionId: sessionId,
        });
        if (!exists) {
          return reply.code(403).send({
            error: "Session or workspace is not available to this account",
            code: "forbidden",
          });
        }
        if (options.checkEligibility) {
          const refusal = await options.checkEligibility({
            auth,
            workspaceId,
            productSessionId: sessionId,
          });
          if (refusal) {
            return reply.code(refusal.status).send(refusal.body);
          }
        }

        let reason = requestedReason;
        if (!reason) {
          const userHosts = await options.broker.listForUser(auth.user.id, "account");
          const userActive = userHosts.filter((h) => h.status === "creating" || h.status === "bound" || h.status === "busy");
          reason = userActive.length >= options.broker.quotaLimit ? "user_quota" : "platform_capacity";
        }

        const { record, created } = await queueStore.enqueue({
          userId: auth.user.id,
          ownerUserId: workspace.ownerUserId,
          workspaceId,
          sessionId,
          directory: workspace.directory,
          prompt,
          reason,
        });
        options.queueDispatcher?.kick();

        const allActive = await queueStore.listActiveAll();
        notifyQueueEvent(auth.user.id, allActive, "queue_enqueued");
        const userActive = allActive.filter((item) => item.userId === auth.user.id);
        const idx = userActive.findIndex((item) => item.id === record.id);
        return reply.send({
          created,
          item: presentQueueItem(record, allActive, idx >= 0 ? idx : 0, Math.max(1, userActive.length)),
        });
      } catch (error) {
        return sendSandboxError(reply, error);
      }
    });

    app.patch<{ Params: { sessionId: string } }>(
      "/api/sandbox/queue/:sessionId",
      async (request, reply) => {
        const auth = await requireUser(options, request, reply);
        if (!auth) return;
        const parsed = patchQueueBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: "Invalid queue prompt update", code: "sandbox_bad_request" });
        }
        try {
          const updated = await queueStore.updatePrompt(
            auth.user.id,
            request.params.sessionId,
            parsed.data.prompt,
            parsed.data.mode ?? "append",
          );
          const allActive = await queueStore.listActiveAll();
          notifyQueueEvent(auth.user.id, allActive, "queue_prompt_updated");
          const userActive = allActive.filter((item) => item.userId === auth.user.id);
          const idx = userActive.findIndex((item) => item.id === updated.id);
          return reply.send({
            item: presentQueueItem(updated, allActive, idx >= 0 ? idx : 0, Math.max(1, userActive.length)),
          });
        } catch (error) {
          return sendSandboxError(reply, error);
        }
      },
    );

    app.delete<{ Params: { sessionId: string } }>(
      "/api/sandbox/queue/:sessionId",
      async (request, reply) => {
        const auth = await requireUser(options, request, reply);
        if (!auth) return;
        try {
          const { queueId } = request.query as { queueId?: unknown };
          if (queueId !== undefined && (typeof queueId !== "string" || !queueId)) {
            return reply.code(400).send({ error: "Invalid queue id", code: "invalid_queue_id" });
          }
          const cancelled = await queueStore.cancel(auth.user.id, request.params.sessionId, undefined, queueId);
          if (!cancelled) {
            return reply.code(404).send({ error: "Queued session not found", code: "queue_not_found" });
          }
          const allActive = await queueStore.listActiveAll();
          notifyQueueEvent(auth.user.id, allActive, "queue_cancelled");
          options.queueDispatcher?.kick();
          return reply.send({ cancelled: true, prompt: cancelled.prompt });
        } catch (error) {
          return sendSandboxError(reply, error);
        }
      },
    );
  }

  /**
   * "休眠": checkpoint, sync COS, and stop the host while keeping it resumable.
   * It frees one active slot. Providers that cannot pause release instead.
   */
  app.post<{ Params: { sessionId: string } }>(
    "/api/sandbox/sessions/:sessionId/pause",
    async (request, reply) => {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = (request.body ?? {}) as { force?: unknown };
      const force = body.force === true;
      const target = {
        sessionId: request.params.sessionId,
        userId: auth.user.id,
        reason: "user" as const,
        ...(force ? { force: true } : {}),
      };
      try {
        const host = await options.broker.hostOf(target.sessionId);
        if (host && host.userId === auth.user.id && host.status === "busy") {
          // A running turn is never put to sleep behind the user's back; they stop or release it.
          return reply.code(409).send({ error: "The host is running a turn. Stop it or release the host.", code: "sandbox_busy" });
        }
        try {
          return reply.send(await options.broker.pause(target));
        } catch (error) {
          if (error instanceof SandboxError && error.code === "sandbox_pause_unsupported") {
            return reply.send(await options.broker.release(target));
          }
          throw error;
        }
      } catch (error) {
        return sendSandboxError(reply, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/sandbox/sessions/:sessionId/release",
    async (request, reply) => {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = (request.body ?? {}) as { force?: unknown };
      const force = body.force === true;
      try {
        const result = await options.broker.release({
          sessionId: request.params.sessionId,
          userId: auth.user.id,
          reason: "user",
          force,
        });
        return reply.send(result);
      } catch (error) {
        return sendSandboxError(reply, error);
      }
    },
  );
};

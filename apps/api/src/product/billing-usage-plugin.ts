import type { FastifyPluginAsync } from "fastify";
import { and, eq } from "drizzle-orm";
import { billingPeriodId } from "@/lib/billing/credits";
import { billingDb } from "@/lib/billing/database";
import { ensurePeriodFreeGrant, getSessionSettledUsage, getSessionsSettledUsage } from "@/lib/billing/ledger";
import { subscriptionView, usageView, type TrendRange } from "@/lib/billing/presentation";
import { db } from "@/lib/db";
import { getAgentHistoryStore } from "@/lib/storage/agent-history";
import { mysqlRuntimeSessions } from "../runtime-sessions";
import { agentSessions, userAccessKeys } from "@/lib/db/schema";
import { exceptionStatus, requireUser, type ProductRouteOptions } from "./http";

// A runtime binding is replaced on rebuild. The transcript retains earlier
// OpenCode ids, including turns from a host that is no longer bound.
async function productRuntimeIds(userId: string, productId: string) {
  const rows = await db.select({ workspaceId: agentSessions.workspaceId })
    .from(agentSessions)
    .where(and(eq(agentSessions.ownerUserId, userId), eq(agentSessions.id, productId)))
    .limit(2);
  if (rows.length !== 1) return null;
  const { workspaceId } = rows[0];
  const [history, binding] = await Promise.all([
    getAgentHistoryStore().getSession(userId, workspaceId, productId),
    mysqlRuntimeSessions.findByProductSessionId(productId),
  ]);
  if (!history) return null;
  const ids = new Set<string>();
  if (binding?.ownerUserId === userId && binding.workspaceId === workspaceId) {
    for (const id of binding.opencodeSessionIds) ids.add(id);
  }
  for (const msg of history.opencode?.messages ?? []) {
    if (msg && typeof msg === "object" && "opencodeSessionId" in msg &&
        typeof msg.opencodeSessionId === "string" && msg.opencodeSessionId.trim()) {
      ids.add(msg.opencodeSessionId.trim());
    }
  }
  return [...ids];
}

const RANGES: TrendRange[] = ["7d", "30d", "period"];

/**
 * Read-only billing usage for the settings page. Mirrors the Next server's
 * `GET /api/billing/usage?range=` handler: same auth, same live ledger view,
 * no mutations other than the idempotent period free grant.
 */
export const billingUsagePlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.get("/api/billing/subscription", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      const view = await subscriptionView(auth.user.id);
      const [key] = await billingDb.select({
        prefix: userAccessKeys.prefix, createdAt: userAccessKeys.createdAt, revokedAt: userAccessKeys.revokedAt,
      }).from(userAccessKeys).where(eq(userAccessKeys.userId, auth.user.id)).limit(1);
      const assigned = Boolean(key && !key.revokedAt);
      return reply.header("Cache-Control", "no-store").send({
        ...view,
        accessKey: {
          status: assigned ? "assigned" : "unassigned",
          masked: assigned ? key!.prefix + "…" : null,
          createdAt: assigned ? key!.createdAt : null,
          selfService: false,
        },
      });
    } catch (error) {
      const status = exceptionStatus(error, "Billing unavailable");
      return reply.code(status.status).send({ error: status.error });
    }
  });

  // Authoritative per-session compute, settled by the gateway ledger. The chat
  // view polls this on a finished turn and replaces its local token estimate,
  // so "已消耗 X 算力" matches the settings usage detail to one decimal.
  app.get("/api/billing/session-usage", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    const query = request.query as { session?: string; sessions?: string; productSessionId?: string } | undefined;
    if (query?.productSessionId !== undefined) {
      const id = query.productSessionId;
      if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(id) || query.session || query.sessions) {
        return reply.code(400).send({ error: "Invalid product session id" });
      }
      try {
        const ids = await productRuntimeIds(auth.user.id, id);
        if (!ids) return reply.code(403).send({ code: "forbidden", error: "Forbidden" });
        const usage = await getSessionsSettledUsage(auth.user.id, ids);
        return reply.header("Cache-Control", "no-store").send(usage);
      } catch (error) {
        const status = exceptionStatus(error, "Billing unavailable");
        return reply.code(status.status).send({ error: status.error });
      }
    }
    const sessionsParam = query?.sessions?.trim();
    const session = query?.session?.trim();
    if (!sessionsParam && !session) return reply.code(400).send({ error: "Missing session id" });
    try {
      if (sessionsParam) {
        const ids = sessionsParam.split(",").map((part) => part.trim()).filter(Boolean);
        if (ids.length === 0 || ids.length > 500) return reply.code(400).send({ error: "Invalid session count" });
        const usage = await getSessionsSettledUsage(auth.user.id, ids);
        return reply.header("Cache-Control", "no-store").send(usage);
      }
      const usage = await getSessionSettledUsage(auth.user.id, session!);
      return reply.header("Cache-Control", "no-store").send(usage);
    } catch (error) {
      const status = exceptionStatus(error, "Billing unavailable");
      return reply.code(status.status).send({ error: status.error });
    }
  });

  app.get("/api/billing/usage", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;

    const query = request.query as { range?: string; period?: string } | undefined;
    const range = query?.range;
    const period = query?.period;
    if (range !== undefined && !RANGES.includes(range as TrendRange)) {
      return reply.code(400).send({ error: "Invalid usage range" });
    }
    if (period !== undefined && (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(period) || period > billingPeriodId(new Date()))) {
      return reply.code(400).send({ error: "Invalid billing period" });
    }

    try {
      const now = new Date();
      await ensurePeriodFreeGrant(auth.user.id, now);
      // `range` is validated against RANGES above; narrow it to the typed union
      // instead of passing an unchecked string into usageView.
      const view = await usageView(auth.user.id, (range as TrendRange | undefined) ?? "period", period, now);
      return reply.header("Cache-Control", "no-store").send(view);
    } catch (error) {
      const status = exceptionStatus(error, "Billing unavailable");
      return reply.code(status.status).send({ error: status.error });
    }
  });
};

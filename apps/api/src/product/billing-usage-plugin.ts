import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { billingPeriodId } from "@/lib/billing/credits";
import { billingDb } from "@/lib/billing/database";
import { ensurePeriodFreeGrant, getSessionSettledUsage, getSessionsSettledUsage } from "@/lib/billing/ledger";
import { subscriptionView, usageView, type TrendRange } from "@/lib/billing/presentation";
import { userAccessKeys } from "@/lib/db/schema";
import { exceptionStatus, requireUser, type ProductRouteOptions } from "./http";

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
    const query = request.query as { session?: string; sessions?: string } | undefined;
    const sessionsParam = query?.sessions?.trim();
    const session = query?.session?.trim();
    if (!sessionsParam && !session) return reply.code(400).send({ error: "Missing session id" });
    try {
      if (sessionsParam) {
        const ids = sessionsParam.split(",").map((part) => part.trim()).filter(Boolean);
        if (ids.length === 0) return reply.code(400).send({ error: "Missing session id" });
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

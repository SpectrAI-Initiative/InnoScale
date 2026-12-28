import type { FastifyPluginAsync } from "fastify";
import { requireAdmin } from "../product/access";
import { readJson, sendError, sendJson, type ProductRouteOptions } from "../product/http";

export interface BillingAdminRouteOptions extends ProductRouteOptions {
  /** Suspends or resumes the account; returns whether anything changed. */
  setSuspension: (userId: string, input: { suspended: boolean; actorUserId: string; reason: string }) =>
    Promise<{ changed: boolean; suspendedAt: string | null }>;
  listSuspended: () => Promise<Array<{ userId: string; suspendedAt: string; suspendedReason: string | null }>>;
  /** Releases the user's live sandboxes (checkpoint first). Absent when no Broker runs. */
  releaseSandboxes?: (userId: string, why: string) => Promise<number>;
}

/**
 * Administrators suspend or resume a user's billing account (A7). A suspended
 * account is refused with 402 wherever credit would be used, whatever its
 * balance, and its running and paused sandboxes are released on suspension
 * so nothing keeps consuming through the Gateway or the Relay.
 */
export const billingAdminRoutesPlugin: FastifyPluginAsync<BillingAdminRouteOptions> = async (app, options) => {
  app.get("/api/admin/billing/suspensions", async (request, reply) => {
    const auth = await requireAdmin(options, request, reply);
    if (!auth) return;
    return sendJson(reply, 200, { suspensions: await options.listSuspended() });
  });

  app.patch("/api/admin/billing/suspension", async (request, reply) => {
    const auth = await requireAdmin(options, request, reply);
    if (!auth) return;
    const body = await readJson<Record<string, unknown>>(request);
    const userId = typeof body.userId === "string" ? body.userId : "";
    if (!userId) return sendError(reply, "Missing userId", 400);
    if (typeof body.suspended !== "boolean") return sendError(reply, "suspended must be true or false", 400);
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (body.suspended && !reason) return sendError(reply, "A reason is required to suspend a billing account", 400);
    if (reason.length > 200) return sendError(reply, "The reason is longer than 200 characters", 400);

    let result: { changed: boolean; suspendedAt: string | null };
    try {
      result = await options.setSuspension(userId, { suspended: body.suspended, actorUserId: auth.user.id, reason });
    } catch (error) {
      if (error instanceof Error && error.message === "Billing user not found") return sendError(reply, "User not found", 404);
      throw error;
    }
    // Released on every suspend request, not only the first: a retry finishes what a failed one left.
    const released = body.suspended && options.releaseSandboxes
      ? await options.releaseSandboxes(userId, `billing account suspended: ${reason}`)
      : 0;
    request.log.info({ userId, suspended: body.suspended, changed: result.changed, released, actor: auth.user.id }, "billing suspension");
    return sendJson(reply, 200, { userId, suspended: body.suspended, suspendedAt: result.suspendedAt, changed: result.changed, releasedSandboxes: released });
  });
};

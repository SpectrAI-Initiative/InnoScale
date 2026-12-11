import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { billingAdminRoutesPlugin, type BillingAdminRouteOptions } from "./admin-routes";

function authAs(role: "admin" | "user"): AuthContext {
  return { user: { id: role === "admin" ? "admin-1" : "user-1", role, email: "x@example.test", name: "X" } } as never;
}

async function build(role: "admin" | "user" | null, overrides: Partial<BillingAdminRouteOptions> = {}) {
  const setSuspension = vi.fn().mockResolvedValue({ changed: true, suspendedAt: "2026-12-11T02:00:00.000Z" });
  const listSuspended = vi.fn().mockResolvedValue([{ userId: "user-2", suspendedAt: "2026-12-11T02:00:00.000Z", suspendedReason: "abuse" }]);
  const releaseSandboxes = vi.fn().mockResolvedValue(2);
  const app = Fastify();
  await app.register(billingAdminRoutesPlugin, {
    authenticate: async () => (role ? authAs(role) : null),
    setSuspension, listSuspended, releaseSandboxes,
    ...overrides,
  });
  return { app, setSuspension, listSuspended, releaseSandboxes };
}

const patch = (app: Awaited<ReturnType<typeof build>>["app"], payload: unknown) =>
  app.inject({ method: "PATCH", url: "/api/admin/billing/suspension", payload: payload as never });

describe("billing suspension admin routes", () => {
  it("suspends an account and releases its sandboxes", async () => {
    const { app, setSuspension, releaseSandboxes } = await build("admin");
    const response = await patch(app, { userId: "user-2", suspended: true, reason: "abuse" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ userId: "user-2", suspended: true, changed: true, releasedSandboxes: 2 });
    expect(setSuspension).toHaveBeenCalledWith("user-2", { suspended: true, actorUserId: "admin-1", reason: "abuse" });
    expect(releaseSandboxes).toHaveBeenCalledWith("user-2", "billing account suspended: abuse");
  });

  it("resumes an account without touching sandboxes", async () => {
    const { app, setSuspension, releaseSandboxes } = await build("admin", {});
    setSuspension.mockResolvedValue({ changed: true, suspendedAt: null });
    const response = await patch(app, { userId: "user-2", suspended: false });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ suspended: false, suspendedAt: null, releasedSandboxes: 0 });
    expect(releaseSandboxes).not.toHaveBeenCalled();
  });

  it("requires a reason to suspend, a boolean, and a user", async () => {
    const { app, setSuspension } = await build("admin");
    expect((await patch(app, { userId: "user-2", suspended: true })).statusCode).toBe(400);
    expect((await patch(app, { userId: "user-2", suspended: true, reason: "x".repeat(201) })).statusCode).toBe(400);
    expect((await patch(app, { userId: "user-2", suspended: "yes", reason: "r" })).statusCode).toBe(400);
    expect((await patch(app, { suspended: true, reason: "r" })).statusCode).toBe(400);
    expect(setSuspension).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown user", async () => {
    const { app } = await build("admin", { setSuspension: vi.fn().mockRejectedValue(new Error("Billing user not found")) });
    expect((await patch(app, { userId: "nobody", suspended: true, reason: "r" })).statusCode).toBe(404);
  });

  it("is for administrators only", async () => {
    const asUser = await build("user");
    expect((await patch(asUser.app, { userId: "user-2", suspended: true, reason: "r" })).statusCode).toBe(403);
    expect((await asUser.app.inject({ method: "GET", url: "/api/admin/billing/suspensions" })).statusCode).toBe(403);
    expect(asUser.setSuspension).not.toHaveBeenCalled();
    const anonymous = await build(null);
    expect((await patch(anonymous.app, { userId: "user-2", suspended: true, reason: "r" })).statusCode).toBe(401);
  });

  it("lists suspended accounts for administrators", async () => {
    const { app } = await build("admin");
    const response = await app.inject({ method: "GET", url: "/api/admin/billing/suspensions" });
    expect(response.statusCode).toBe(200);
    expect(response.json().suspensions).toEqual([{ userId: "user-2", suspendedAt: "2026-12-11T02:00:00.000Z", suspendedReason: "abuse" }]);
  });
});

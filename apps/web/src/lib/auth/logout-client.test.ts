import { afterEach, describe, expect, it, vi } from "vitest";
import { resetTelemetryClientForTests, trackButtonClick } from "@/lib/telemetry/client";
import { logoutThroughIdentityProvider } from "./logout-client";

describe("logoutThroughIdentityProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetTelemetryClientForTests();
  });

  it("revokes session without calling telemetry when the telemetry queue is empty", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ logoutUrl: "/auth/logout" }),
    });
    const globalFetch = vi.fn();
    vi.stubGlobal("fetch", globalFetch);

    await logoutThroughIdentityProvider(fetchImpl as unknown as typeof fetch);

    expect(globalFetch).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledWith("/api/auth/logout", {
      method: "POST",
      credentials: "include",
    });
    expect(assign).toHaveBeenCalledWith("/auth/logout");
  });

  it("flushes queued telemetry before revoking the session cookie", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const order: string[] = [];

    const globalFetch = vi.fn(async () => {
      order.push("telemetry");
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    });
    vi.stubGlobal("fetch", globalFetch);

    const logoutFetch = vi.fn(async () => {
      order.push("logout");
      return {
        ok: true,
        json: async () => ({}),
      };
    });

    trackButtonClick("auth.logout", { uiZone: "auth", label: "退出登录" });
    await logoutThroughIdentityProvider(logoutFetch as unknown as typeof fetch);

    expect(order).toEqual(["telemetry", "logout"]);
    expect(assign).toHaveBeenCalledWith("/login");
  });
});

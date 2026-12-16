import { afterEach, describe, expect, it, vi } from "vitest";
import { logoutThroughIdentityProvider } from "./logout-client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("logoutThroughIdentityProvider", () => {
  it("follows Keycloak logoutUrl when provided", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ logoutUrl: "http://localhost:8280/realms/innoscale/protocol/openid-connect/logout" }),
    });

    await logoutThroughIdentityProvider(fetchImpl as unknown as typeof fetch);

    expect(fetchImpl).toHaveBeenCalledWith("/api/auth/logout", {
      method: "POST",
      credentials: "include",
    });
    expect(assign).toHaveBeenCalledWith(
      "http://localhost:8280/realms/innoscale/protocol/openid-connect/logout",
    );
  });

  it("falls back to the signed-out login entry when logoutUrl is absent", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });

    await logoutThroughIdentityProvider(fetchImpl as unknown as typeof fetch);
    expect(assign).toHaveBeenCalledWith("/login?state=innoscale-signed-out");
  });
});

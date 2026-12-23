import { afterEach, describe, expect, it, vi } from "vitest";
import { broadcastAuth } from "./auth-broadcast";
import { logoutThroughIdentityProvider, ONEID_LOGOUT_STORAGE_KEY } from "./logout-client";

vi.mock("./auth-broadcast", () => ({ broadcastAuth: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("logoutThroughIdentityProvider", () => {
  it("broadcasts, marks same-origin Keycloak logout, then follows logoutUrl", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1:3000/workspace", origin: "http://127.0.0.1:3000", assign },
      sessionStorage,
    });
    const logoutUrl =
      "http://127.0.0.1:3000/auth/realms/innoscale/protocol/openid-connect/logout?client_id=innoscale-daily";
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ logoutUrl }),
    });

    await logoutThroughIdentityProvider(fetchImpl as unknown as typeof fetch);

    expect(broadcastAuth).toHaveBeenCalledWith({ type: "logout" });
    expect(sessionStorage.getItem(ONEID_LOGOUT_STORAGE_KEY)).toMatch(/^\d+$/);
    expect(assign).toHaveBeenCalledWith(logoutUrl);
  });

  it("does not mark storage when logoutUrl is on another origin", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { href: "https://pre.innoscale.cn/", origin: "https://pre.innoscale.cn", assign },
      sessionStorage,
    });
    const logoutUrl = "https://innoscale.cn/auth/realms/innoscale/protocol/openid-connect/logout";
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ logoutUrl }),
    });

    await logoutThroughIdentityProvider(fetchImpl as unknown as typeof fetch);

    expect(sessionStorage.getItem(ONEID_LOGOUT_STORAGE_KEY)).toBeNull();
    expect(assign).toHaveBeenCalledWith(logoutUrl);
  });

  it("lands on the signed-out login entry when logoutUrl is absent", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1:3000/", origin: "http://127.0.0.1:3000", assign },
      sessionStorage,
    });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });

    await logoutThroughIdentityProvider(fetchImpl as unknown as typeof fetch);
    expect(assign).toHaveBeenCalledWith("/login?state=innoscale-signed-out");
  });
});

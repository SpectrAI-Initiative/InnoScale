import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { AUTH_REFRESH_MS, AUTH_ME_PATH, useAuthUser } from "./use-auth";

const ME = {
  user: { id: "user-1", email: "user@innoscale.cn", name: "Member", role: "user", isActive: true, lastLoginAt: null, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" },
  session: { expiresAt: "2027-01-01T08:00:00.000Z" },
  authMode: "local",
  isAuthDisabled: false,
};

const me = (status: number) =>
  vi.fn(() => Promise.resolve(new Response(JSON.stringify(status === 200 ? ME : { error: "Unauthorized" }), { status })));

/** A fresh cache per test, and no automatic retries that would race the assertions. */
const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>{children}</SWRConfig>
);

/** Same cache isolation, but leaves retry policy to the hook under test. */
const retryWrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useAuthUser", () => {
  it("reads the user and when the session ends", async () => {
    const fetchMock = me(200);
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useAuthUser(), { wrapper });

    await waitFor(() => expect(result.current.user?.email).toBe("user@innoscale.cn"));
    expect(result.current.sessionExpiresAt).toBe("2027-01-01T08:00:00.000Z");
    expect(result.current.expired).toBe(false);
    expect(fetchMock).toHaveBeenCalledWith(AUTH_ME_PATH, expect.objectContaining({ credentials: "include" }));
  });

  it("stops looking signed in as soon as the session answers 401", async () => {
    const fetchMock = me(200);
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useAuthUser(), { wrapper });
    await waitFor(() => expect(result.current.user).not.toBeNull());

    fetchMock.mockImplementation(me(401));
    await act(async () => {
      await result.current.mutate();
    });

    await waitFor(() => expect(result.current.expired).toBe(true));
    expect(result.current.user).toBeNull();
    expect(result.current.isAuthDisabled).toBe(false);
    expect(result.current.sessionExpiresAt).toBeNull();
  });

  it("re-reads the session now and then, which is also what renews it server-side", async () => {
    vi.useFakeTimers();
    const fetchMock = me(200);
    vi.stubGlobal("fetch", fetchMock);
    const { unmount, result } = renderHook(() => useAuthUser(), { wrapper });
    // Fake timers: `waitFor` would never tick, so time is moved by hand and state is read after it.
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    await pass(1_000);
    expect(result.current.user).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await pass(AUTH_REFRESH_MS - 1_001);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pass(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(AUTH_REFRESH_MS).toBeLessThanOrEqual(15 * 60 * 1000);

    unmount();
    await pass(AUTH_REFRESH_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats a 401 as signed out and does not retry it or flash loading", async () => {
    vi.useFakeTimers();
    const unauthorized = () => Promise.resolve(new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }));
    const fetchMock = vi.fn(unauthorized);
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useAuthUser(), { wrapper: retryWrapper });
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    await pass(1_000);
    expect(result.current.expired).toBe(true);
    expect(result.current.user).toBeNull();
    expect(result.current.isLoading).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await pass(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    let finish = (_response: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    let refreshing: Promise<unknown> = Promise.resolve();
    act(() => { refreshing = result.current.mutate(); });
    await pass(0);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.user).toBeNull();

    await act(async () => {
      finish(new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }));
      await refreshing;
    });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.expired).toBe(true);
  });
});

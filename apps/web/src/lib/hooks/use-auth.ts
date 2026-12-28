import useSWR from "swr";
import { ApiError, apiRequest } from "@/api/http";
import type { AuthMeResponse } from "@/types/auth";

/**
 * How often the session is read again while the page is visible. `GET
 * /api/auth/me` is also the request that renews the session server-side once
 * it is nearly over, so a tab that stays open stays signed in, and the shell
 * learns soon when the session did end.
 */
export const AUTH_REFRESH_MS = 10 * 60 * 1000;

const AUTH_ME_PATH = "/api/auth/me";

function authFetcher(path: string): Promise<AuthMeResponse> {
  return apiRequest<AuthMeResponse>(path);
}

export function useAuthUser() {
  // SWR keeps the last good answer next to a failed refresh. An ended session
  // must not keep looking signed in because of it, so a 401 clears the user.
  const { data, error, isLoading, mutate } = useSWR<AuthMeResponse, ApiError>(AUTH_ME_PATH, authFetcher, {
    refreshInterval: AUTH_REFRESH_MS,
    // A 401 is the signed-out answer. Retrying it never fills `data`, and SWR
    // then sets `isLoading` on every attempt, which unmounts the page.
    shouldRetryOnError: (err) => !(err instanceof ApiError && err.status === 401),
  });
  const expired = error?.status === 401;
  // The first answer, including 401, is enough to paint the shell. Later
  // refreshes must not flash the loading screen over an open login dialog.
  const known = data !== undefined || error !== undefined;

  return {
    user: expired ? null : (data?.user ?? null),
    authMode: data?.authMode ?? "local",
    isAuthDisabled: expired ? false : (data?.isAuthDisabled ?? false),
    /** When the app session ends (ISO), as the control plane reports it. */
    sessionExpiresAt: expired ? null : (data?.session?.expiresAt ?? null),
    isLoading: isLoading && !known,
    error,
    /** True when the last refresh answered 401: the app session is gone. */
    expired,
    mutate,
  };
}

export { AUTH_ME_PATH };

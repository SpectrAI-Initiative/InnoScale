import { createContext, useContext } from "react";
import type { HostOverview, HostState, HostView, QueuedHostView } from "@/api/sandbox-hosts";

export interface HostReleaseEvent {
  sessionId: string;
  seq: number;
}

/**
 * One account-wide view of the user's hosts ("主机"), shared by the rail
 * dots, the host capsule/drawer, the conversation status strip and the quota
 * card. It replaces the per-component guessing that used to disagree: every
 * surface reads the same `overview` and refreshes it through the same call.
 * The provider lives in host-overview.tsx.
 */
export interface HostOverviewValue {
  supported: boolean;
  overview: HostOverview | null;
  /** Bumps on every successful read, so callers can wait for a fresh answer. */
  version: number;
  /** Increments immediately when `sleep` or `release` succeeds for a session. */
  lastRelease?: HostReleaseEvent | null;
  /** Sessions currently mid-sleep or mid-release so chat polling stops before teardown. */
  stoppingSessionIds?: ReadonlySet<string>;
  /** The host of one conversation; `none` when it has no live host. */
  hostOf(productSessionId: string): HostView | null;
  stateOf(productSessionId: string): HostState;
  /** True when `continue` for this conversation would get a slot right now. */
  slotAvailableFor(productSessionId: string): boolean;
  /** Server-authoritative queued state for a session when backed by control-plane queue. */
  queueOf?: (productSessionId: string) => QueuedHostView | null;
  /** True when at least one session for this user is queued or dispatching in the server queue. */
  hasQueued?: boolean;
  refresh(): Promise<HostOverview | null>;
  sleep(productSessionId: string): Promise<void>;
  release(productSessionId: string): Promise<void>;
}

const noop = async () => {};

/** Without a provider (or without a broker) every host surface hides itself. */
export const EMPTY_HOST_OVERVIEW: HostOverviewValue = {
  supported: false,
  overview: null,
  version: 0,
  lastRelease: null,
  hostOf: () => null,
  stateOf: () => "none",
  slotAvailableFor: () => true,
  queueOf: () => null,
  hasQueued: false,
  refresh: async () => null,
  sleep: noop,
  release: noop,
};

export const HostOverviewContext = createContext<HostOverviewValue>(EMPTY_HOST_OVERVIEW);

export function useHostOverview(): HostOverviewValue {
  return useContext(HostOverviewContext);
}

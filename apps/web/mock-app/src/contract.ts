/**
 * The mount contract from the App's side. Mirrors
 * src/features/agent-runtime/opencode/types.ts in the shell; the two must stay in sync.
 */
import type { Locale, Theme } from "./bridge";

export interface OpenCodeServerConnection {
  type: "http";
  /** Absolute same-origin Agent Gateway base. */
  url: string;
}

export interface OpenCodeAppProps {
  /** Agent Gateway for this session. */
  server: OpenCodeServerConnection;
  /** opencodeSessionId from the control-plane session mapping. */
  sessionId: string;
  /** Sent as the `x-innoscale-session` request header on every request to the Gateway. */
  productSessionId: string;
  /** Follows the shell's light/dark setting. Defaults to "system". */
  theme?: Theme;
  /** Follows the shell's language. Defaults to "en". */
  locale?: Locale;
}

/** Unmounts the App. A mounted App may also accept new props without remounting. */
export interface OpenCodeAppDispose {
  (): void;
  update?(props: OpenCodeAppProps): void;
}

/** Mirrors `SESSION_HEADER` in the shell (src/features/agent-runtime/opencode/server-connection.ts). */
export const SESSION_HEADER = "x-innoscale-session";

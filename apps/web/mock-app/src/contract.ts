/**
 * The mount contract from the App's side. Mirrors
 * src/features/agent-runtime/opencode/types.ts in the shell; the two must stay in sync.
 */
import type { Locale, Theme } from "./bridge";

export interface OpenCodeServerConnection {
  type: "http";
  /** Same-origin Agent Gateway base. */
  url: string;
}

export interface OpenCodeAppProps {
  /** Agent Gateway for this session. */
  server: OpenCodeServerConnection;
  /** opencodeSessionId from the control-plane session mapping. */
  sessionId: string;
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

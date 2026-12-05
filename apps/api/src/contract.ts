/**
 * Shared between the control plane's routes and the Gateway: what the browser
 * sends a runtime request through, how it names the product session, and
 * where the official App builds are served from.
 */
export const GATEWAY = {
  /** Browser-facing base path. Upstream `/api/x` is reached as `/api/opencode/api/x`. */
  path: "/api/opencode",
  /** Names the product session on every Gateway request. */
  sessionHeader: "x-innoscale-session",
} as const;

/** Browser-facing root of the official OpenCode App builds, one directory per pin. */
export const APP_BASE_PATH = "/opencode-app" as const;

/**
 * Shared between the binding response and the Gateway: what the browser sends
 * a runtime request through, and how it names the product session.
 */
export const GATEWAY = {
  /** Browser-facing base path. Upstream `/api/x` is reached as `/api/opencode/api/x`. */
  path: "/api/opencode",
  /** Names the product session on every Gateway request. */
  sessionHeader: "x-innoscale-session",
} as const;

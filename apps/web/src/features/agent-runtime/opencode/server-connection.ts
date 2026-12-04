/**
 * How the embedded App reaches the Agent Gateway. Same-origin only: the Gateway
 * validates the `INNOSCALE_session*` cookie, resolves the session mapping and
 * attaches the Runtime Ticket itself, so the browser holds no ticket or password.
 */
export interface OpenCodeServerConnection {
  type: "http";
  /**
   * Absolute Gateway base for this session. Upstream 2.1.4 runs `server.url`
   * through `normalizeServerUrl`, which prefixes `http://` to anything without
   * a protocol, so a path such as "/api/opencode" would not name this origin.
   */
  url: string;
}

/**
 * Request header that names the product session on every Gateway request. The
 * Gateway refuses a request without it (400) and does not let a request through
 * to another account's session (404). The same name as `GATEWAY.sessionHeader`
 * in the control plane; both are pinned by the shared fixture.
 */
export const SESSION_HEADER = "x-innoscale-session";

/** The Gateway's same-origin path as the App needs it: resolved against the page. */
export function absoluteServerUrl(url: string, base: string = document.baseURI): string {
  return new URL(url, base).href;
}

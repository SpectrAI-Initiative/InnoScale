/**
 * How the embedded App reaches the Agent Gateway. Same-origin only: the Gateway
 * validates the `INNOSCALE_session*` cookie, resolves the session mapping and
 * attaches the Runtime Ticket itself, so the browser holds no ticket or password.
 */
export interface OpenCodeServerConnection {
  type: "http";
  /** Same-origin Agent Gateway base, normally "/api/opencode". */
  url: string;
}

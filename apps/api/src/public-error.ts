/** Shape the control-plane error handler can read off a thrown value. */
export interface PublicHttpErrorInput {
  statusCode?: number;
  httpStatus?: number;
  message?: string;
  code?: string;
}

/**
 * Maps a thrown error to the JSON the browser shows.
 * Sandbox errors carry `httpStatus` and `code`; Fastify only looks at
 * `statusCode`, so without this a checkpoint failure becomes
 * `{ error: "Internal Server Error" }` and the real code never leaves the log.
 */
export function publicHttpError(error: PublicHttpErrorInput): { status: number; body: { error: string; code?: string } } {
  const rawCode = typeof error.code === "string" ? error.code : "";
  const code = rawCode && !rawCode.startsWith("FST_") ? rawCode : "";
  const sandboxStatus = typeof error.httpStatus === "number" && error.httpStatus >= 400 && error.httpStatus < 600
    ? error.httpStatus
    : undefined;
  const status = sandboxStatus
    ?? (typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500);
  if (sandboxStatus && code) {
    return { status, body: { error: error.message?.trim() || code, code } };
  }
  if (status >= 500) return { status, body: { error: "Internal error" } };
  return { status, body: { error: error.message?.trim() || "Request failed" } };
}

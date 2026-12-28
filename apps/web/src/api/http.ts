/**
 * Small JSON client for the control plane. Same-origin requests carry the
 * `INNOSCALE_session*` cookies; the browser never holds an OpenCode password
 * or a sandbox address.
 */
export class ApiError extends Error {
  readonly status: number;
  /** Machine-readable reason when the server provides one (reserved contract field). */
  readonly code: string | undefined;
  readonly path: string;
  /** Parsed JSON body of the error response, when there was one. */
  readonly body: unknown;

  constructor(status: number, message: string, options: { code?: string; path?: string; body?: unknown } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = options.code;
    this.path = options.path ?? "";
    this.body = options.body ?? null;
  }
}

interface ApiRequestInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  /** Aborts with a `timeout` ApiError after this long. */
  timeoutMs?: number;
}

type ErrorBody = { error?: unknown; code?: unknown; message?: unknown };

/** Status phrases that hide the server's real explanation. */
const GENERIC_ERROR_TEXT = new Set([
  "Internal Server Error",
  "Internal error",
  "Bad Gateway",
  "Service Unavailable",
  "Gateway Timeout",
]);

function errorCode(body: unknown): string | undefined {
  return typeof body === "object" && body !== null && "code" in body && typeof body.code === "string"
    ? body.code
    : undefined;
}

function errorText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function errorMessage(body: unknown, status: number, path: string): string {
  if (typeof body === "object" && body !== null) {
    const record = body as ErrorBody;
    const error = errorText(record.error);
    const message = errorText(record.message);
    const specific = [error, message].find((text) => text && !GENERIC_ERROR_TEXT.has(text));
    if (specific) return specific;
    if (error || message) return error || message;
  }
  return `Request failed: ${path} ${status}`;
}

export async function readApiResponse<T>(response: Response, path: string): Promise<T> {
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, response.status, path), {
      code: errorCode(body),
      path,
      body,
    });
  }
  return body as T;
}

export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number | undefined) {
  if (!timeoutMs) return { signal, clear: () => {} };
  const controller = new AbortController();
  const timedOut = () => controller.abort(new DOMException("Timeout", "TimeoutError"));
  const timer = setTimeout(timedOut, timeoutMs);
  const onOuterAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

export async function apiRequest<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
  const method = init.method ?? "GET";
  const timeout = withTimeout(init.signal, init.timeoutMs);
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "include",
      headers: init.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: timeout.signal,
    });
  } catch (error) {
    if (timeout.signal?.aborted && init.signal?.aborted !== true) {
      throw new ApiError(0, `Request timed out: ${method} ${path}`, { code: "timeout", path });
    }
    throw error;
  } finally {
    timeout.clear();
  }
  return readApiResponse<T>(response, path);
}

/** True when `error` is the caller cancelling its own request (not a failure to show). */
export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

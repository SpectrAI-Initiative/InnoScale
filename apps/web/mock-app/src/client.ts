/**
 * Minimal client for the OpenCode HTTP + SSE API the official App consumes,
 * behind the same-origin Agent Gateway. No password or token is ever sent from
 * here: the Gateway validates the session cookie and attaches the Runtime
 * Ticket itself. A 401 from the Gateway therefore means "session gone", which
 * the official App answers with its server-password prompt.
 */
export interface ToolState {
  status: "pending" | "running" | "completed" | "error";
  input?: Record<string, unknown>;
  output?: string;
  title?: string;
  error?: string;
  time: { start: number | null; end: number | null };
  metadata: Record<string, unknown>;
}

export interface Part {
  id: string;
  sessionID: string;
  messageID: string;
  type: "text" | "reasoning" | "tool";
  text?: string;
  time?: { start: number | null; end: number | null };
  callID?: string;
  tool?: string;
  state?: ToolState;
}

export interface Message {
  id: string;
  sessionID: string;
  role: "user" | "assistant";
  time: { created: number; completed: number | null };
  parts: Part[];
  error?: { name: string; data?: string } | null;
  modelID?: string;
  providerID?: string;
  agent?: string;
}

export interface PermissionAsk {
  id: string;
  sessionID: string;
  permission: string;
  title: string;
  metadata: Record<string, unknown>;
  time: { created: number };
  always: boolean;
}

export interface GatewayEvent {
  type: string;
  payload: unknown;
}

export class GatewayError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.code = code;
  }
}

export type StreamState = "open" | "reconnecting";

export interface OpencodeClient {
  /** `GET /global/health`; the response status is what the official App's connection gate reads. */
  health(signal?: AbortSignal): Promise<Response>;
  messages(sessionId: string, signal?: AbortSignal): Promise<Message[]>;
  prompt(sessionId: string, text: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  replyPermission(id: string, response: "once" | "always" | "reject"): Promise<void>;
  /** Subscribes to the event stream and keeps reconnecting until the returned function is called. */
  subscribe(
    onEvent: (event: GatewayEvent) => void,
    onState?: (state: StreamState, attempts: number) => void,
  ): () => void;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** A request that got no complete answer, the way the official App's client reports one. */
function networkError(error: unknown): never {
  if (isAbort(error)) throw error;
  throw new GatewayError(0, `Network error: ${error instanceof Error ? error.message : String(error)}`);
}

function errorCode(body: string): string | null {
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

/** Statuses whose responses never carry a body. */
const NO_BODY = new Set([204, 205, 304]);

/**
 * Reads a response body to the end before handing the response on. The shell
 * follows this App's Gateway traffic through the browser's record of it, and
 * Chromium records a request only once its body has been read. `null` for a
 * status that has no body.
 */
async function readBody(response: Response): Promise<string | null> {
  return NO_BODY.has(response.status) ? null : response.text();
}

/** Parses `data:` frames out of a response body. */
export async function pumpEvents(body: ReadableStream<Uint8Array>, onEvent: (event: GatewayEvent) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end === -1) break;
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        try {
          onEvent(JSON.parse(data) as GatewayEvent);
        } catch {
          // Not JSON: ignore the frame, as eventsource clients do.
        }
      }
    }
  }
}

/**
 * @param headers sent on every request. The shell names the product session
 * with `x-innoscale-session`, as the official App must: the Gateway finds the
 * session's directory and rules by it.
 */
export function createOpencodeClient(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  headers: Record<string, string> = {},
): OpencodeClient {
  const base = baseUrl.replace(/\/+$/, "");

  async function call(path: string, init: RequestInit & { json?: boolean } = {}): Promise<unknown> {
    let response: Response;
    let body: string;
    try {
      response = await fetchImpl(`${base}${path}`, {
        ...init,
        headers: {
          ...headers,
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      });
      body = (await readBody(response)) ?? "";
    } catch (error) {
      networkError(error);
    }
    if (!response.ok) throw new GatewayError(response.status, `HTTP ${response.status} ${path}`, errorCode(body));
    return init.json ? (JSON.parse(body) as unknown) : undefined;
  }

  async function send(path: string, body: unknown): Promise<void> {
    await call(path, { method: "POST", body: JSON.stringify(body) });
  }

  function subscribe(onEvent: (event: GatewayEvent) => void, onState: (state: StreamState, attempts: number) => void = () => {}): () => void {
    let stopped = false;
    let attempts = 0;
    let controller: AbortController | null = null;

    void (async () => {
      while (!stopped) {
        controller = new AbortController();
        try {
          const response = await fetchImpl(`${base}/global/event`, {
            signal: controller.signal,
            headers: { ...headers, Accept: "text/event-stream" },
          });
          if (!response.ok || !response.body) {
            const detail = (await readBody(response)) ?? "";
            throw new GatewayError(response.status, `event stream returned ${response.status}`, errorCode(detail));
          }
          attempts = 0;
          onState("open", 0);
          await pumpEvents(response.body, onEvent);
          throw new GatewayError(0, "The event stream closed");
        } catch (error) {
          if (stopped || isAbort(error)) return;
        }
        if (stopped) return;
        attempts += 1;
        onState("reconnecting", attempts);
        // Backs off from one second to ten, like the official App's event client.
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10_000, 1_000 * 2 ** (attempts - 1))));
      }
    })();

    return () => {
      stopped = true;
      controller?.abort();
    };
  }

  return {
    health: async (signal) => {
      const response = await fetchImpl(`${base}/global/health`, { signal, headers });
      // The same response with its body read; the status is what the connection gate looks at.
      return new Response(await readBody(response), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    },
    messages: async (sessionId, signal) =>
      (await call(`/session/${encodeURIComponent(sessionId)}/message`, { signal, json: true })) as Message[],
    prompt: (sessionId, text) => send(`/session/${encodeURIComponent(sessionId)}/prompt`, { parts: [{ type: "text", text }] }),
    abort: (sessionId) => send(`/session/${encodeURIComponent(sessionId)}/abort`, {}),
    replyPermission: (id, response) => send(`/permission/${encodeURIComponent(id)}/reply`, { response }),
    subscribe,
  };
}

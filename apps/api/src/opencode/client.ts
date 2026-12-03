import type {
  ImportUserMessage,
  ImportAssistantMessage,
  ModelRef,
  SessionImportPayload,
  SessionInfo,
} from "./types";

export class OpenCodeError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    body: string,
  ) {
    super(`OpenCode ${status} at ${path}: ${body.slice(0, 500)}`);
    this.name = "OpenCodeError";
  }
}

export interface OpenCodeClientOptions {
  baseUrl: string;
  password: string;
  fetchImpl?: typeof fetch;
}

interface RequestOptions {
  /** Session routes are scoped to a project directory through a header. */
  directory?: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  expect?: "json" | "none" | "raw";
}

export type PermissionDecision = "once" | "always" | "reject";

function unwrap<T>(json: unknown): T {
  if (json && typeof json === "object" && "data" in json) {
    return (json as { data: T }).data;
  }
  return json as T;
}

/**
 * Thin HTTP client for the handful of OpenCode 2.1.4 routes the bridge uses.
 * Kept small on purpose so it stays easy to fake in tests; the official SDK is
 * not required.
 */
export class OpenCodeClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenCodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authorization = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(directory?: string): Record<string, string> {
    return {
      authorization: this.authorization,
      ...(directory ? { "x-opencode-directory": directory } : {}),
    };
  }

  private url(path: string, query?: RequestOptions["query"]) {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  private async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.fetchImpl(this.url(path, options.query), {
      method,
      headers: {
        ...this.headers(options.directory),
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
    if (options.expect === "raw") return response as T;
    if (!response.ok) {
      throw new OpenCodeError(response.status, path, await response.text().catch(() => ""));
    }
    if (options.expect === "none") return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  createSession(
    directory: string,
    input: { agent: string; model: ModelRef; permissions?: unknown[]; title?: string },
  ): Promise<SessionInfo> {
    return this.request("POST", "/api/session", {
      directory,
      body: { location: { directory }, ...input },
    }).then((json) => unwrap<SessionInfo>(json));
  }

  getSession(sessionId: string, directory: string): Promise<SessionInfo> {
    return this.request("GET", `/api/session/${encodeURIComponent(sessionId)}`, { directory }).then((json) =>
      unwrap<SessionInfo>(json),
    );
  }

  deleteSession(sessionId: string, directory: string): Promise<void> {
    return this.request("DELETE", `/api/session/${encodeURIComponent(sessionId)}`, { directory, expect: "none" });
  }

  switchModel(sessionId: string, directory: string, model: ModelRef): Promise<void> {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/model`, {
      directory,
      body: { model },
      expect: "none",
    });
  }

  /** Sessions whose agent loop is currently owned by this OpenCode process. */
  listActiveSessions(): Promise<Record<string, unknown>> {
    return this.request("GET", "/api/session/active").then((json) => unwrap<Record<string, unknown>>(json));
  }

  prompt(
    sessionId: string,
    directory: string,
    input: { text: string; delivery?: "steer" | "queue" },
  ): Promise<{ id?: string }> {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      directory,
      body: { text: input.text, delivery: input.delivery ?? "queue" },
    }).then((json) => unwrap<{ id?: string }>(json));
  }

  interrupt(sessionId: string, directory: string): Promise<{ interrupted?: boolean }> {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, { directory });
  }

  replyPermission(
    sessionId: string,
    directory: string,
    requestId: string,
    decision: PermissionDecision,
  ): Promise<void> {
    return this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      { directory, body: { decision }, expect: "none" },
    );
  }

  async listPendingForms(sessionId: string, directory: string): Promise<Array<{ id: string }>> {
    const forms = await this.request("GET", `/api/session/${encodeURIComponent(sessionId)}/form`, {
      directory,
    }).then((json) => unwrap<Array<{ id: string }>>(json));
    return Array.isArray(forms) ? forms : [];
  }

  cancelForm(sessionId: string, directory: string, formId: string, message: string): Promise<void> {
    return this.request("DELETE", `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`, {
      directory,
      query: { message },
      expect: "none",
    });
  }

  importSession(payload: SessionImportPayload, directory: string): Promise<SessionInfo> {
    return this.request("POST", "/api/experimental/session/import", { directory, body: payload }).then((json) =>
      unwrap<SessionInfo>(json),
    );
  }

  /**
   * Per-session durable event log. With event persistence on it replays the
   * events after `after` and then follows. Under `opencode serve` on 2.1.4
   * persistence is off upstream, so it returns a single `log.synced` line and
   * nothing else (measured against the real runtime, 2026-12-02). The bridge
   * still reads it, which is why the bridge does not work on a real `serve`.
   */
  streamSessionLog(sessionId: string, directory: string, after: number, signal: AbortSignal): Promise<Response> {
    return this.request<Response>("GET", `/api/experimental/session/${encodeURIComponent(sessionId)}/log`, {
      directory,
      query: { after, follow: "true" },
      signal,
      expect: "raw",
    });
  }

  /** Global live feed (durable + ephemeral events of every session). No replay. */
  streamEvents(signal: AbortSignal): Promise<Response> {
    return this.request<Response>("GET", "/api/event", { signal, expect: "raw" });
  }
}

export type { ImportUserMessage, ImportAssistantMessage, SessionImportPayload };

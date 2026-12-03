import type { FastifyBaseLogger } from "fastify";
import type { OpenCodeClient } from "./client";
import { readSse } from "./sse";
import type { OpenCodeEvent } from "./types";

export type EventHandler = (event: OpenCodeEvent) => void;

const MAX_BACKOFF_MS = 10_000;

function backoff(failures: number) {
  return Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.max(0, failures - 1));
}

function isEvent(value: unknown): value is OpenCodeEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string" &&
    typeof (value as { data?: unknown }).data === "object" &&
    (value as { data?: unknown }).data !== null
  );
}

/**
 * One shared connection to OpenCode's global live event feed.
 * The feed has no replay, so the bridge only uses it for live-only events
 * (stream deltas, permission asks) and expects durable events from the
 * per-session log, which is empty under `opencode serve` (see
 * `streamSessionLog`). Reconnects with backoff when the connection drops.
 */
export class OpenCodeEventHub {
  private readonly bySession = new Map<string, Set<EventHandler>>();
  private lifecycle: AbortController | null = null;
  private stopped = false;
  private failures = 0;

  constructor(
    private readonly client: Pick<OpenCodeClient, "streamEvents">,
    private readonly log: Pick<FastifyBaseLogger, "info" | "warn">,
  ) {}

  start(): void {
    if (this.lifecycle || this.stopped) return;
    this.lifecycle = new AbortController();
    void this.loop(this.lifecycle.signal);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.lifecycle?.abort();
    this.lifecycle = null;
  }

  /** Events of one session. Returns an unsubscribe function. */
  subscribe(sessionId: string, handler: EventHandler): () => void {
    const handlers = this.bySession.get(sessionId) ?? new Set<EventHandler>();
    handlers.add(handler);
    this.bySession.set(sessionId, handlers);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) this.bySession.delete(sessionId);
    };
  }

  private dispatch(event: OpenCodeEvent): void {
    const sessionID = (event.data as { sessionID?: unknown }).sessionID;
    if (typeof sessionID !== "string") return;
    for (const handler of this.bySession.get(sessionID) ?? []) handler(event);
  }

  private async loop(lifecycle: AbortSignal): Promise<void> {
    while (!lifecycle.aborted) {
      const connection = new AbortController();
      const abortConnection = () => connection.abort();
      lifecycle.addEventListener("abort", abortConnection, { once: true });

      try {
        const response = await this.client.streamEvents(connection.signal);
        if (!response.ok || !response.body) {
          throw new Error(`event feed responded ${response.status}`);
        }
        this.failures = 0;
        this.log.info({ status: response.status }, "opencode event feed connected");

        for await (const message of readSse(response.body, connection.signal)) {
          if (message.data === "[DONE]") continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(message.data);
          } catch {
            continue;
          }
          if (isEvent(parsed)) this.dispatch(parsed);
        }
        if (!lifecycle.aborted) throw new Error("event feed closed");
      } catch (error) {
        if (!lifecycle.aborted) {
          this.failures += 1;
          this.log.warn({ err: error }, "opencode event feed disconnected");
        }
      } finally {
        lifecycle.removeEventListener("abort", abortConnection);
      }

      if (lifecycle.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, backoff(this.failures));
        lifecycle.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}

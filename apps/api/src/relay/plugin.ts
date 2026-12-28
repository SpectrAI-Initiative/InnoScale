import { applyConversationScope } from "./conversation-scope";
import { once } from "node:events";
import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { isRelayToken } from "../broker/credentials";

// Only report known capabilities. Never log prompts, arguments or arbitrary MCP names.
export function searchCapabilities(tools: unknown) {
  const names = new Set(
    Array.isArray(tools) ? tools.map((tool) => tool?.function?.name) : [],
  );
  return {
    webSearch: names.has("web_search"),
    legacySearch: names.has("deepseek_search"),
    builtinSearch: names.has("websearch"),
    webFetch: names.has("webfetch"),
  };
}

export interface RelayOptions {
  /** Key the OpenCode runtime presents; never the provider key itself. */
  relayKey: string;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  /**
   * Rewrite the request's `model` before forwarding: `"a=b,c=d"`. Providers
   * name the same model differently (TokenHub `deepseek-v4.1-flash` is
   * `deepseek-flash` on the official API); the runtime keeps one stable name.
   * Unset or empty means no rewriting.
   */
  modelMap?: Record<string, string>;
  /**
   * Accepts a sandbox's own relay token (broker/credentials.ts). Sandboxes
   * never get `relayKey` itself; only the static sidecar presents it.
   */
  verifyToken?: (token: string) => Promise<boolean>;
  /**
   * Max time to wait for the provider's FIRST byte (response + first SSE
   * chunk). A provider that silently hangs — accepts the connection, never
   * responds, never closes — is the failure mode this guards against: without
   * a deadline the relay waits forever and the runtime shows a stuck turn.
   * Only applies BEFORE the first byte: once streaming has begun we must not
   * retry (that would duplicate content downstream). Defaults to 60s.
   */
  firstByteTimeoutMs?: number;
  /** Retries after a first-byte timeout or a connection failure. Defaults to 2. */
  maxRetries?: number;
  /** Delay between retries, ms. Defaults to 500. */
  retryDelayMs?: number;
  /**
   * Max idle wait between chunks once streaming has begun, ms. Prevents an
   * upstream stall after the first byte from wedging a turn indefinitely.
   * Defaults to 90s.
   */
  streamIdleTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 500;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

function bearer(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  return match?.[1]?.trim() || undefined;
}

function keyMatches(presented: string | undefined, expected: string): boolean {
  if (!presented || !expected) return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Parses `"a=b, c=d"` into a map; blank segments and the empty string are ignored. */
export function parseModelMap(raw: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const segment of (raw ?? "").split(",")) {
    const index = segment.indexOf("=");
    if (index === -1) continue;
    const from = segment.slice(0, index).trim();
    const to = segment.slice(index + 1).trim();
    if (from && to) map[from] = to;
  }
  return map;
}

/**
 * Minimal OpenAI-compatible relay. The runtime sends normal chat-completions
 * requests with the relay key; the provider key is injected here and nowhere else.
 *
 * Upstream requests get a first-byte deadline with bounded retries. A provider
 * that hangs after accepting the request (observed: one turn stalled 53 minutes)
 * is retried, and if all attempts fail we return a definite error so the runtime
 * can surface it instead of waiting forever. Retries never happen after bytes
 * have started flowing to the client.
 */
export const relayPlugin: FastifyPluginAsync<RelayOptions> = async (app, options) => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const upstream = options.upstreamBaseUrl.replace(/\/+$/, "");
  const modelMap = options.modelMap ?? {};
  const firstByteTimeoutMs = options.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;

  app.addContentTypeParser("application/json", (_request, payload, done) =>
    done(null, payload),
  );

  app.post("/chat/completions", async (request, reply) => {
    const presented = bearer(request.headers.authorization);
    const allowed =
      keyMatches(presented, options.relayKey) ||
      (!!presented && isRelayToken(presented) && !!options.verifyToken && (await options.verifyToken(presented)));
    if (!allowed) {
      return reply.code(401).send({
        error: {
          message: "Invalid relay key",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      });
    }

    // Buffer the body once so it can be replayed on retry. Chat-completions
    // payloads are small JSON (the SSE *response* is what streams), so reading
    // it here costs nothing and makes retries reliable.
    let body: string | undefined;
    if (request.body) {
      const raw = request.body as ReadableStream<Uint8Array> | Buffer | string;
      let buf: Buffer;
      if (typeof raw === "string") buf = Buffer.from(raw);
      else if (Buffer.isBuffer(raw)) buf = raw;
      else buf = Buffer.from(await new Response(raw).arrayBuffer());
      body = buf.toString("utf8");
      if (body) {
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(body) as Record<string, unknown>;
        } catch {
          return reply.code(400).send({
            error: { message: "Request body is not valid JSON", type: "invalid_request_error" },
          });
        }
        if (json && applyConversationScope(json)) body = JSON.stringify(json);
        request.log.info(searchCapabilities(json?.tools), "relay search capabilities");
        if (typeof json?.model === "string" && Object.hasOwn(modelMap, json.model)) {
          json.model = modelMap[json.model];
          body = JSON.stringify(json);
        }
      }
    }

    // `writableFinished` (not `writableEnded`) is true only when the response
    // really reached the client; on a client disconnect the socket teardown
    // still sets `writableEnded`, which must count as an abort.
    const clientAbort = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) clientAbort.abort();
    });
    if (clientAbort.signal.aborted) return reply;

    const baseInit: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: request.headers.accept ?? "application/json",
        authorization: `Bearer ${options.upstreamApiKey}`,
      },
      body,
      duplex: "half",
    };

    // Attempt fetch + first byte together, with a hard deadline. Retries are
    // safe here precisely because no bytes have reached the client yet.
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let first: ReadableStreamReadResult<Uint8Array> | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const attemptAbort = new AbortController();
      const timer = setTimeout(() => attemptAbort.abort(), firstByteTimeoutMs);
      const signal = AbortSignal.any([clientAbort.signal, attemptAbort.signal]);
      try {
        const res = await fetchImpl(`${upstream}/chat/completions`, { ...baseInit, signal });
        response = res;
        if (res.body) {
          reader = res.body.getReader();
          first = await reader.read();
        } else {
          reader = undefined;
          first = undefined;
        }
        clearTimeout(timer);
        break;
      } catch (error) {
        clearTimeout(timer);
        if (reader) {
          try { await reader.cancel(); } catch { /* best effort */ }
          reader = undefined;
        }
        // The runtime walking away is normal (interrupt / navigation), not a
        // relay failure; there is nobody to retry for.
        if (clientAbort.signal.aborted) return reply;

        const timedOut = attemptAbort.signal.aborted;
        if (attempt < maxRetries) {
          request.log.warn(
            { err: error, attempt: attempt + 1, timedOut },
            timedOut ? "relay first byte timed out; retrying" : "relay upstream failed; retrying",
          );
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          continue;
        }

        // All attempts failed. Return a definite error rather than hanging.
        request.log.error(
          { err: error, attempts: attempt + 1, timedOut },
          "relay upstream unavailable after retries",
        );
        return reply.code(timedOut ? 504 : 502).send({
          error: {
            message: timedOut ? "Relay upstream timed out" : "Relay upstream unavailable",
            type: "server_error",
          },
        });
      }
    }

    if (!response) {
      return reply.code(502).send({
        error: { message: "Relay upstream unavailable", type: "server_error" },
      });
    }

    // Stream the provider's (possibly SSE) response through untouched. Past
    // this point the first byte has arrived, so no retry is attempted.
    reply.hijack();
    reply.raw.writeHead(
      response.status,
      Object.fromEntries(
        [
          ["content-type", response.headers.get("content-type") ?? "application/json"],
          ["cache-control", "no-cache"],
          ["x-accel-buffering", "no"],
        ],
      ),
    );
    reply.raw.on("error", () => undefined);
    if (!reader) {
      reply.raw.end();
      return reply;
    }
    const write = async (chunk: Uint8Array) => {
      if (!reply.raw.write(Buffer.from(chunk))) await once(reply.raw, "drain");
    };
    const readWithIdleTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array> | null> => {
      if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) {
        return reader!.read();
      }
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          reader!.read(),
          new Promise<"idle_timeout">((resolve) => {
            idleTimer = setTimeout(() => resolve("idle_timeout"), streamIdleTimeoutMs);
          }),
        ]);
        if (result === "idle_timeout") {
          request.log.warn({ streamIdleTimeoutMs }, "relay upstream stream stalled; aborting");
          void reader!.cancel().catch(() => undefined);
          return null;
        }
        return result;
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
    };
    try {
      if (first && !first.done && first.value) await write(first.value);
      while (true) {
        const next = await readWithIdleTimeout();
        if (!next || next.done) break;
        await write(next.value);
      }
    } catch (error) {
      // The runtime closes its side when a turn is interrupted; the upstream read
      // is then aborted. That is the client going away, not a failure of the relay.
      if (!clientAbort.signal.aborted) throw error;
      request.log.info({ err: error }, "relay client went away; the upstream request was aborted");
    } finally {
      reply.raw.end();
    }
    return reply;
  });
};

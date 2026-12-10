import { once } from "node:events";
import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { isRelayToken } from "../broker/credentials";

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
  fetchImpl?: typeof fetch;
}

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
 */
export const relayPlugin: FastifyPluginAsync<RelayOptions> = async (app, options) => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const upstream = options.upstreamBaseUrl.replace(/\/+$/, "");
  const modelMap = options.modelMap ?? {};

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

    // With a model map the body must be read to rewrite one field; without one
    // it streams through untouched.
    let body: ReadableStream<Uint8Array> | string | undefined = request.body as
      | ReadableStream<Uint8Array>
      | undefined;
    if (Object.keys(modelMap).length > 0 && body) {
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(Buffer.from(await new Response(body).arrayBuffer()).toString("utf8")) as Record<
          string,
          unknown
        >;
      } catch {
        return reply.code(400).send({
          error: { message: "Request body is not valid JSON", type: "invalid_request_error" },
        });
      }
      if (typeof json.model === "string" && modelMap[json.model]) json.model = modelMap[json.model];
      body = JSON.stringify(json);
    }

    const abort = new AbortController();
    // `writableFinished` (not `writableEnded`) is true only when the response
    // really reached the client; on a client disconnect the socket teardown
    // still sets `writableEnded`, which must count as an abort.
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) abort.abort();
    });

    // Node fetch requires an explicit duplex for streamed request bodies.
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: request.headers.accept ?? "application/json",
        authorization: `Bearer ${options.upstreamApiKey}`,
      },
      body,
      signal: abort.signal,
      duplex: "half",
    };

    let response: Response;
    try {
      response = await fetchImpl(`${upstream}/chat/completions`, init);
    } catch (error) {
      if (abort.signal.aborted) return reply;
      request.log.error({ err: error }, "relay upstream request failed");
      return reply.code(502).send({
        error: { message: "Relay upstream unavailable", type: "server_error" },
      });
    }

    // Stream the provider's (possibly SSE) response through untouched.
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
    if (!response.body) {
      reply.raw.end();
      return reply;
    }
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!reply.raw.write(Buffer.from(value))) await once(reply.raw, "drain");
      }
    } catch (error) {
      // The runtime closes its side when a turn is interrupted; the upstream read
      // is then aborted. That is the client going away, not a failure of the relay.
      if (!abort.signal.aborted) throw error;
      request.log.info({ err: error }, "relay client went away; the upstream request was aborted");
    } finally {
      reply.raw.end();
    }
    return reply;
  });
};

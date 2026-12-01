import { once } from "node:events";
import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";

export interface RelayOptions {
  /** Key the OpenCode runtime presents; never the provider key itself. */
  relayKey: string;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  fetchImpl?: typeof fetch;
}

function bearer(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  return match?.[1]?.trim() || undefined;
}

function keyMatches(presented: string | undefined, expected: string): boolean {
  if (!presented) return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Minimal OpenAI-compatible relay. The runtime sends normal chat-completions
 * requests with the relay key; the provider key is injected here and nowhere else.
 */
export const relayPlugin: FastifyPluginAsync<RelayOptions> = async (app, options) => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const upstream = options.upstreamBaseUrl.replace(/\/+$/, "");

  // Hand the request body through as a stream instead of buffering it.
  app.addContentTypeParser("application/json", (_request, payload, done) =>
    done(null, payload),
  );

  app.post("/chat/completions", async (request, reply) => {
    if (!keyMatches(bearer(request.headers.authorization), options.relayKey)) {
      return reply.code(401).send({
        error: {
          message: "Invalid relay key",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      });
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
      body: request.body as ReadableStream | undefined,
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
    } finally {
      reply.raw.end();
    }
    return reply;
  });
};

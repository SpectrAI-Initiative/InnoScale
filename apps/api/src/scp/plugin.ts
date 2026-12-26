import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";

import { isRelayToken } from "../broker/credentials";

/**
 * The SCP Hub proxy: the only place that holds the SCP Hub API key.
 *
 * Skills used to carry the key in their own source (`headers={"SCP-HUB-API-KEY":
 * "sk-..."}`), which put a long-lived shared secret in every sandbox, in the
 * runtime image and in git. A sandbox now calls this route with the short-lived
 * credential the Broker already gave it, and the key is attached here.
 *
 * Rotating the key is then one SSM update: no image rebuild and no skill edit.
 */
export interface ScpOptions {
  /** Shared key, for callers that are not a per-sandbox token (local dev). */
  relayKey: string;
  /** `https://scp.intern-ai.org.cn/api/v1/mcp` — no trailing slash required. */
  upstreamBaseUrl: string;
  /** The real SCP Hub key. Never leaves this process. */
  upstreamApiKey: string;
  /** Verifies a per-sandbox Broker token. */
  verifyToken?: (token: string) => Promise<boolean>;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface ScpRoute {
  Params: { id: string; name: string };
}

/** Tool calls run models; ESMFold and docking are minutes, not seconds. */
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;

/** `2/DrugSDA-Tool` — an id and a server name, nothing else. */
const SERVER_ID = /^[0-9]{1,4}$/;
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Headers that belong to the MCP conversation rather than to transport.
 * `mcp-session-id` is the important one: the Hub issues it on initialize and
 * expects it back on every later call, so dropping it breaks every session.
 */
const FORWARD_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
] as const;
const FORWARD_RESPONSE_HEADERS = ["content-type", "mcp-session-id"] as const;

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

export const scpPlugin: FastifyPluginAsync<ScpOptions> = async (app, options) => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const upstream = options.upstreamBaseUrl.replace(/\/+$/, "");
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  app.addContentTypeParser("application/json", (_request, payload, done) =>
    done(null, payload),
  );

  const handler = async (request: FastifyRequest<ScpRoute>, reply: FastifyReply) => {
    const presented = bearer(request.headers.authorization);
    const allowed =
      keyMatches(presented, options.relayKey) ||
      (!!presented &&
        isRelayToken(presented) &&
        !!options.verifyToken &&
        (await options.verifyToken(presented)));
    if (!allowed) {
      return reply.code(401).send({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Invalid sandbox credential" },
      });
    }

    // Pin the shape of the upstream path. Without this the route would forward
    // any suffix a sandbox asked for, which makes this an open proxy carrying
    // our key.
    const { id, name } = request.params;
    if (!id || !name || !SERVER_ID.test(id) || !SERVER_NAME.test(name)) {
      return reply.code(400).send({
        jsonrpc: "2.0",
        error: { code: -32602, message: "Unknown SCP server" },
      });
    }

    if (!options.upstreamApiKey) {
      request.log.error("scp proxy has no upstream key configured");
      return reply.code(503).send({
        jsonrpc: "2.0",
        error: { code: -32002, message: "SCP Hub is not configured" },
      });
    }

    let body: string | undefined;
    if (request.body) {
      const raw = request.body as ReadableStream<Uint8Array> | Buffer | string;
      if (typeof raw === "string") body = raw;
      else if (Buffer.isBuffer(raw)) body = raw.toString("utf8");
      else body = Buffer.from(await new Response(raw).arrayBuffer()).toString("utf8");
    }

    const headers: Record<string, string> = { "SCP-HUB-API-KEY": options.upstreamApiKey };
    for (const header of FORWARD_REQUEST_HEADERS) {
      const value = request.headers[header];
      if (typeof value === "string" && value) headers[header] = value;
    }
    // The Hub answers either JSON or SSE; ask for both when the caller did not.
    headers.accept ??= "application/json, text/event-stream";

    const clientAbort = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) clientAbort.abort();
    });
    if (clientAbort.signal.aborted) return reply;

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);

    let response: Response;
    try {
      // No retry on purpose: `tools/call` is not idempotent, and replaying one
      // would run the tool twice and bill it twice.
      response = await fetchImpl(`${upstream}/mcp/${id}/${name}`, {
        method: request.method,
        headers,
        body: request.method === "POST" ? body : undefined,
        signal: AbortSignal.any([clientAbort.signal, deadline.signal]),
        // @ts-expect-error -- undici needs this for a streamed request body.
        duplex: "half",
      });
    } catch (error) {
      clearTimeout(timer);
      if (clientAbort.signal.aborted) return reply;
      const timedOut = deadline.signal.aborted;
      request.log.error({ err: error, server: `${id}/${name}`, timedOut }, "scp upstream failed");
      return reply.code(timedOut ? 504 : 502).send({
        jsonrpc: "2.0",
        error: {
          code: timedOut ? -32003 : -32004,
          message: timedOut ? "SCP Hub timed out" : "SCP Hub unavailable",
        },
      });
    }
    clearTimeout(timer);

    reply.hijack();
    const out: Record<string, string> = { "cache-control": "no-cache", "x-accel-buffering": "no" };
    for (const header of FORWARD_RESPONSE_HEADERS) {
      const value = response.headers.get(header);
      if (value) out[header] = value;
    }
    out["content-type"] ??= "application/json";
    reply.raw.writeHead(response.status, out);
    reply.raw.on("error", () => undefined);

    if (!response.body) {
      reply.raw.end();
      return reply;
    }
    const reader = response.body.getReader();
    const write = async (chunk: Uint8Array) => {
      if (!reply.raw.write(Buffer.from(chunk))) await once(reply.raw, "drain");
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) await write(value);
      }
    } catch (error) {
      if (!clientAbort.signal.aborted) throw error;
      request.log.info({ err: error }, "scp client went away; the upstream request was aborted");
    } finally {
      reply.raw.end();
    }
    return reply;
  };

  // The three verbs MCP streamable-http uses: POST to call, GET to open the
  // server's event stream, DELETE to end the session.
  app.post("/mcp/:id/:name", handler);
  app.get("/mcp/:id/:name", handler);
  app.delete("/mcp/:id/:name", handler);
};

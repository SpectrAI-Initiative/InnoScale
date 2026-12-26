import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";

import { isRelayToken } from "../broker/credentials";

/**
 * The Tencent WSA search proxy: the only place that holds the search credential.
 *
 * `tencent_search_mcp.py` in the runtime image can reach the search API three
 * ways -- a gateway proxy, a static bearer key, or CAM TC3 signing. The last two
 * need TENCENT_WSA_API_KEY or TENCENT_WSA_SECRET_ID/KEY inside the sandbox, and
 * assertRuntimeEnvAllowed() refuses every one of those names: they are permanent
 * account credentials, and the model's shell runs as the same uid as the agent,
 * so anything in the sandbox environment is readable by whatever the model runs.
 * The gateway mode is therefore the only one that can work, and this is the
 * gateway it talks to.
 */
export interface SearchOptions {
  /** Shared key, for callers that are not a per-sandbox token (local dev). */
  relayKey: string;
  /** `https://wsa.tencentcloudapi.com` -- no trailing slash required. */
  upstreamBaseUrl: string;
  /** CAM SecretId for the search API. Never leaves this process. */
  secretId: string;
  /** CAM SecretKey for the search API. Never leaves this process. */
  secretKey: string;
  /** Verifies a per-sandbox Broker token. */
  verifyToken?: (token: string) => Promise<boolean>;
  /**
   * Accept the sandbox credential from the URL as well as from a header.
   *
   * The image's search client sends `Authorization` only when it has
   * INNOSCALE_SEARCH_API_KEY, and the sandbox gate refuses that name for ending
   * in _API_KEY, so with the current image the request arrives with no
   * credential at all. A URL carries one through because INNOSCALE_SEARCH_URL is
   * not credential-shaped and so is allowed in. Keep this off wherever the image
   * can send the header instead: a credential in a URL is one bad access log
   * away from being written down.
   */
  allowUrlCredential?: boolean;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Tencent SearchPro, as `tencent_search_mcp.py` calls it. */
const TC_SERVICE = "wsa";
const TC_ACTION = "SearchPro";
const TC_VERSION = "2025-05-08";

/** A search is a network round trip plus ranking, not a model run. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** The only counts the API accepts; anything else is an InvalidParameter. */
const VALID_CNTS = [10, 20, 30, 40, 50] as const;
const MAX_QUERY_CHARS = 512;
const MAX_SITE_CHARS = 253;

/**
 * Take the sandbox credential out of a URL before it is written down.
 *
 * The credential travels in the query string because the image can send it no
 * other way, and Fastify logs req.url verbatim: without this, every search
 * writes a live per-sandbox token into the log. That happened on the first
 * end-to-end call, which is why this exists.
 */
export function redactSearchCredential(url: string): string {
  return url.replace(/([?&]k=)[^&]*/gi, "$1<redacted>");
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

/** Snap to the nearest accepted count, the same way the image's client does. */
function snapCount(value: number): number {
  for (const candidate of VALID_CNTS) if (value <= candidate) return candidate;
  return VALID_CNTS[VALID_CNTS.length - 1];
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string): Buffer =>
  createHmac("sha256", key).update(value).digest();

/**
 * TC3-HMAC-SHA256, the signature Tencent's own SDK produces.
 *
 * Deliberately no X-TC-Region: SearchPro is a global action, and sending a
 * region returns UnsupportedRegion. The image's client sends none either.
 */
function tc3Headers(args: {
  host: string;
  payload: string;
  secretId: string;
  secretKey: string;
  timestamp: number;
}): Record<string, string> {
  const contentType = "application/json; charset=utf-8";
  const date = new Date(args.timestamp * 1000).toISOString().slice(0, 10);
  const canonicalRequest = [
    "POST",
    "/",
    "",
    `content-type:${contentType}\nhost:${args.host}\n`,
    "content-type;host",
    sha256Hex(args.payload),
  ].join("\n");
  const scope = `${date}/${TC_SERVICE}/tc3_request`;
  const stringToSign = ["TC3-HMAC-SHA256", args.timestamp, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(`TC3${args.secretKey}`, date), TC_SERVICE), "tc3_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return {
    Authorization:
      `TC3-HMAC-SHA256 Credential=${args.secretId}/${scope}, ` +
      `SignedHeaders=content-type;host, Signature=${signature}`,
    "Content-Type": contentType,
    Host: args.host,
    "X-TC-Action": TC_ACTION,
    "X-TC-Timestamp": String(args.timestamp),
    "X-TC-Version": TC_VERSION,
  };
}

interface SearchBody {
  Query?: unknown;
  Mode?: unknown;
  Cnt?: unknown;
  Site?: unknown;
}

/**
 * Pin the request shape, the way the SCP route pins its upstream path.
 *
 * Every call here is billed to us, so a sandbox may choose the query and not
 * much else: an unchecked body would let one ask for anything the API sells.
 */
function normalizeBody(raw: unknown): { body: Record<string, unknown> } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Body must be a JSON object" };
  const input = raw as SearchBody;

  const query = typeof input.Query === "string" ? input.Query.trim() : "";
  if (!query) return { error: "Query is required" };
  if (query.length > MAX_QUERY_CHARS) return { error: "Query is too long" };

  const out: Record<string, unknown> = { Query: query };

  if (input.Mode !== undefined) {
    if (input.Mode !== 0 && input.Mode !== 1 && input.Mode !== 2) return { error: "Mode must be 0, 1 or 2" };
    out.Mode = input.Mode;
  } else {
    out.Mode = 0;
  }

  if (input.Cnt !== undefined) {
    if (typeof input.Cnt !== "number" || !Number.isFinite(input.Cnt) || input.Cnt < 1) {
      return { error: "Cnt must be a positive number" };
    }
    out.Cnt = snapCount(Math.floor(input.Cnt));
  } else {
    out.Cnt = VALID_CNTS[0];
  }

  if (input.Site !== undefined) {
    if (typeof input.Site !== "string") return { error: "Site must be a string" };
    const site = input.Site.trim();
    if (site.length > MAX_SITE_CHARS) return { error: "Site is too long" };
    if (site) out.Site = site;
  }

  return { body: out };
}

export const searchPlugin: FastifyPluginAsync<SearchOptions> = async (app, options) => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const upstream = options.upstreamBaseUrl.replace(/\/+$/, "");
  const host = new URL(upstream).host;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const handler = async (
    request: FastifyRequest<{ Querystring: { k?: string } }>,
    reply: FastifyReply,
  ) => {
    const presented =
      bearer(request.headers.authorization) ??
      (options.allowUrlCredential ? request.query?.k?.trim() || undefined : undefined);
    const allowed =
      keyMatches(presented, options.relayKey) ||
      (!!presented &&
        isRelayToken(presented) &&
        !!options.verifyToken &&
        (await options.verifyToken(presented)));
    if (!allowed) {
      return reply.code(401).send({
        Response: { Error: { Code: "AuthFailure", Message: "Invalid sandbox credential" } },
      });
    }

    if (!options.secretId || !options.secretKey) {
      request.log.error("search proxy has no upstream credential configured");
      return reply.code(503).send({
        Response: { Error: { Code: "ServiceUnavailable", Message: "Search is not configured" } },
      });
    }

    const normalized = normalizeBody(request.body);
    if ("error" in normalized) {
      return reply.code(400).send({
        Response: { Error: { Code: "InvalidParameter", Message: normalized.error } },
      });
    }
    const payload = JSON.stringify(normalized.body);

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    let response: Response;
    try {
      // No retry: the client in the image already retries, and every attempt is
      // billed. Two layers of retry multiply the bill for one failure.
      response = await fetchImpl(`${upstream}/`, {
        method: "POST",
        headers: tc3Headers({
          host,
          payload,
          secretId: options.secretId,
          secretKey: options.secretKey,
          timestamp: Math.floor(Date.now() / 1000),
        }),
        body: payload,
        signal: deadline.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const timedOut = deadline.signal.aborted;
      request.log.error({ err: error, timedOut }, "search upstream failed");
      return reply.code(timedOut ? 504 : 502).send({
        Response: {
          Error: {
            Code: timedOut ? "RequestTimeout" : "ServiceUnavailable",
            Message: timedOut ? "Search timed out" : "Search unavailable",
          },
        },
      });
    }
    clearTimeout(timer);

    const text = await response.text();
    reply.code(response.status);
    reply.header("content-type", response.headers.get("content-type") ?? "application/json");
    return reply.send(text);
  };

  app.post("/SearchPro", handler);
};

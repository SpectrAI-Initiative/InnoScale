import http from "node:http";
import https from "node:https";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { mayAccessBinding } from "../binding/access";
import { GATEWAY } from "../contract";
import type { AppDeps, RuntimeTarget } from "../deps";
import type { RuntimeSession } from "../runtime-sessions";
import {
  classifyRequest,
  encodePath,
  forcedDenyRules,
  normalizeUpstreamPath,
  withForcedRules,
} from "./policy";

export interface GatewayPluginOptions {
  authenticate: AppDeps["authenticate"];
  runtimeSessions: AppDeps["runtimeSessions"];
  runtime: RuntimeTarget;
}

type Headers = Record<string, string | string[]>;

/** Headers that belong to one connection and are never carried to the other side. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** The browser's own headers: the Gateway speaks for itself towards the runtime. */
const CLIENT_ONLY = [
  "host",
  "content-length",
  "cookie",
  "authorization",
  "expect",
  GATEWAY.sessionHeader,
  "x-opencode-directory",
];

/** Largest upstream body the Gateway reads itself (a session info document). */
const READ_LIMIT = 1024 * 1024;

type Log = FastifyRequest["log"];

function namedByConnection(headers: IncomingHttpHeaders): string[] {
  const value = headers.connection;
  const text = Array.isArray(value) ? value.join(",") : value ?? "";
  return text
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

/** Copies headers minus the hop-by-hop ones and those named in `skip`. */
function carryOver(headers: IncomingHttpHeaders, skip: string[]): Headers {
  const dropped = new Set([...HOP_BY_HOP, ...skip, ...namedByConnection(headers)]);
  const carried: Headers = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || dropped.has(name)) continue;
    carried[name] = value;
  }
  return carried;
}

function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
}

function send(target: URL, method: string, headers: Headers, body?: Buffer): http.ClientRequest {
  const transport = target.protocol === "https:" ? https : http;
  const outgoing = body ? { ...headers, "content-length": String(body.length) } : headers;
  const request = transport.request(target, { method, headers: outgoing });
  request.end(body);
  return request;
}

function arrived(request: http.ClientRequest): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });
}

/** The whole body, or null when it is cut short or larger than `limit`. */
function readBody(response: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (body: Buffer | null) => {
      if (settled) return;
      settled = true;
      resolve(body);
    };
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        response.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => finish(Buffer.concat(chunks)));
    response.on("error", () => finish(null));
    response.on("close", () => {
      if (!response.complete) finish(null);
    });
  });
}

function jsonObject(body: Buffer | undefined): Record<string, unknown> | null {
  if (body === undefined || body.length === 0) return {};
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function createdSessionId(body: Buffer): string | null {
  const json = jsonObject(body);
  const id = json && (json.data as { id?: unknown } | undefined)?.id;
  return typeof id === "string" ? id : null;
}

/** The value when it is a JSON object, otherwise an empty one. */
function plainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** The runtime could not be asked; distinct from it answering about a session. */
class RuntimeUnreachable extends Error {
  constructor(cause: unknown) {
    super("runtime could not be reached for a session lookup");
    this.cause = cause;
  }
}

/**
 * `/api/opencode/*`: passes the browser's OpenCode requests to the runtime
 * unchanged, after proving three things per request: who the caller is, which
 * product session the request belongs to, and that both the route and the
 * runtime session it names are the binding's. The workspace directory and the
 * runtime's credentials come from the binding and the configuration, never
 * from the browser.
 */
export const gatewayPlugin: FastifyPluginAsync<GatewayPluginOptions> = async (app, options) => {
  const upstream = new URL(options.runtime.baseUrl);
  const forced = forcedDenyRules(options.runtime.forceDeny);

  // The raw bytes are what gets forwarded; only a few routes have their JSON read.
  const keepRaw = (
    _request: FastifyRequest,
    payload: IncomingMessage,
    done: (error: Error | null, body: Buffer) => void,
  ) => {
    const chunks: Buffer[] = [];
    payload.on("data", (chunk: Buffer) => chunks.push(chunk));
    payload.on("end", () => done(null, Buffer.concat(chunks)));
    payload.on("error", (error) => done(error, Buffer.alloc(0)));
  };
  app.addContentTypeParser(["application/json", "text/plain"], keepRaw);
  app.addContentTypeParser("*", keepRaw);

  /** The browser's query string, minus its auth token and pinned to `directory`. */
  function pinnedQuery(search: string, directory: string): URLSearchParams {
    const query = new URLSearchParams(search);
    query.delete("auth_token");
    query.set("location[directory]", directory);
    return query;
  }

  function targetFor(path: string, query: URLSearchParams): URL {
    const target = new URL(upstream);
    target.pathname = path;
    target.search = query.toString();
    return target;
  }

  /** The browser's headers without anything that identifies the browser, plus the runtime's directory and credentials. */
  function headersFor(incoming: IncomingHttpHeaders, directory: string): Headers {
    const headers = carryOver(incoming, CLIENT_ONLY);
    headers["x-opencode-directory"] = encodeURIComponent(directory);
    if (options.runtime.password) headers["authorization"] = basicAuth(options.runtime.password);
    return headers;
  }

  /** Headers for a request whose response the Gateway reads itself: never compressed. */
  function readableHeaders(headers: Headers): Headers {
    return { ...headers, "accept-encoding": "identity" };
  }

  async function recordSession(
    binding: RuntimeSession,
    mutate: (ids: string[]) => string[],
    log: Log,
  ): Promise<void> {
    try {
      await options.runtimeSessions.updateSessionIds(binding.id, mutate);
    } catch (error) {
      // The runtime session exists upstream; without the record the next request to it is refused.
      log.error({ err: error, productSessionId: binding.productSessionId }, "runtime session ids not recorded");
    }
  }

  /**
   * Whether `sessionId` may be used through this binding. A session the runtime
   * created on its own (a subagent's child of a bound session) is not recorded
   * yet: the runtime is asked where it lives, and it is recorded when that is
   * the binding's directory, the only one the Gateway creates sessions in.
   */
  async function admitsSession(
    sessionId: string,
    binding: RuntimeSession,
    headers: Headers,
    log: Log,
  ): Promise<boolean> {
    if (binding.opencodeSessionIds.includes(sessionId)) return true;

    const request = send(
      targetFor(`/api/session/${encodeURIComponent(sessionId)}`, pinnedQuery("", binding.directory)),
      "GET",
      readableHeaders(headers),
    );
    let response: IncomingMessage;
    try {
      response = await arrived(request);
    } catch (error) {
      // The runtime could not be asked at all; unlike its answering "no such
      // session", this is not a decision about the session.
      throw new RuntimeUnreachable(error);
    }
    if (response.statusCode !== 200) {
      response.resume();
      return false;
    }
    const body = await readBody(response, READ_LIMIT);
    const json = body === null ? null : jsonObject(body);
    const located = json && (json.data as { location?: { directory?: unknown } } | undefined)?.location?.directory;
    if (located !== binding.directory) return false;

    await recordSession(
      binding,
      (ids) => (ids.includes(sessionId) ? ids : [...ids, sessionId]),
      log,
    );
    return true;
  }

  app.all("/*", async (request, reply) => {
    const productSessionId = request.headers[GATEWAY.sessionHeader];
    if (typeof productSessionId !== "string" || productSessionId.length === 0) {
      return reply.code(400).send({ error: `Missing ${GATEWAY.sessionHeader} header` });
    }
    const auth = await options.authenticate(request);
    if (!auth) return reply.code(401).send({ error: "Unauthorized" });

    const binding = await options.runtimeSessions.findByProductSessionId(productSessionId);
    if (!binding || !mayAccessBinding(auth, binding)) {
      return reply.code(404).send({ error: "Agent session binding not found" });
    }

    // The rules are judged on the decoded, resolved path, so no spelling of a
    // route gets around them. Allowed requests keep the path as the browser
    // sent it: file routes carry encoded paths of their own.
    const incoming = new URL(request.raw.url ?? "/", "http://gateway");
    const rawPath = incoming.pathname.slice(GATEWAY.path.length);
    const path = normalizeUpstreamPath(rawPath);
    const method = (request.raw.method ?? "GET").toUpperCase();
    // Like the runtime's own router, which serves /api/INFO as /api/info.
    if (!path || !(path.toLowerCase() === "/api" || path.toLowerCase().startsWith("/api/"))) {
      return reply.code(404).send({ error: "Not an OpenCode route" });
    }
    const decision = classifyRequest(method, path);
    if (decision.kind === "denied") {
      return reply.code(403).send({ error: "This route is not available through the gateway" });
    }

    const query = pinnedQuery(incoming.search, binding.directory);
    const headers = headersFor(request.headers, binding.directory);
    if ("sessionId" in decision) {
      // An unrecorded session needs a lookup. Not being able to ask the runtime
      // is not "this session is not yours": the browser is told the runtime is
      // down, so a retry makes sense once it is back.
      let admitted: boolean;
      try {
        admitted = await admitsSession(decision.sessionId, binding, headers, request.log);
      } catch (error) {
        if (reply.raw.destroyed) return reply;
        request.log.error({ err: error, path }, "runtime lookup failed");
        return reply.code(502).send({ error: "Agent runtime is unavailable" });
      }
      if (!admitted) {
        return reply.code(404).send({ error: "Runtime session is not part of this agent session" });
      }
    }

    // The body is forwarded byte for byte unless the route carries something
    // that has to be the binding's: the directory of a new or moved session,
    // or a replacement of the permission rules.
    const body = Buffer.isBuffer(request.body) ? request.body : undefined;
    let outgoing = body;
    let forwardedPath = rawPath;
    let intercept = false;
    let json: Record<string, unknown> | undefined;
    switch (decision.kind) {
      case "create":
      case "import":
      case "move":
      case "update": {
        const parsed = jsonObject(body);
        if (!parsed) return reply.code(400).send({ error: "Request body is not valid JSON" });
        json = parsed;
        break;
      }
      default:
        break;
    }
    switch (decision.kind) {
      case "create":
        intercept = true;
        json!.location = { directory: binding.directory };
        json!.permissions = withForcedRules(json!.permissions, forced);
        break;
      case "import": {
        intercept = true;
        const info = plainObject(json!.info);
        info.permissions = withForcedRules(info.permissions, forced);
        json!.location = { directory: binding.directory };
        json!.info = info;
        break;
      }
      case "fork":
        intercept = true;
        break;
      case "move":
        // The move payload has the location fields at its top level.
        json!.directory = binding.directory;
        break;
      case "update":
        // Only a body that replaces the rules is touched; any other update goes on untouched.
        if (json!.permissions === undefined) json = undefined;
        else json!.permissions = withForcedRules(json!.permissions, forced);
        break;
      default:
        break;
    }
    // Routes with a runtime session in the path carry no path data of their own,
    // so they are forwarded in the form the rules were judged on.
    if (decision.kind !== "pass") forwardedPath = encodePath(path);
    if (json) outgoing = Buffer.from(JSON.stringify(json));

    const target = targetFor(forwardedPath, query);
    const upstreamRequest = send(
      target,
      method,
      intercept ? readableHeaders(headers) : headers,
      outgoing,
    );
    // The browser going away ends the runtime's work, for the event stream and long requests alike.
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) upstreamRequest.destroy();
    });

    let response: IncomingMessage;
    try {
      response = await arrived(upstreamRequest);
    } catch (error) {
      if (reply.raw.destroyed) return reply;
      request.log.error({ err: error, path }, "runtime request failed");
      return reply.code(502).send({ error: "Agent runtime is unavailable" });
    }

    const status = response.statusCode ?? 502;
    reply.hijack();
    reply.raw.writeHead(status, response.statusMessage, carryOver(response.headers, []));
    response.once("error", () => reply.raw.destroy());
    response.once("close", () => {
      if (!response.complete && !reply.raw.writableFinished) reply.raw.destroy();
    });

    if (intercept) {
      // Created sessions are recorded from the response, which is then passed on as it was.
      const payload = await readBody(response, READ_LIMIT);
      if (payload === null) {
        reply.raw.destroy();
        return reply;
      }
      if (isSuccess(status)) {
        const sessionId = createdSessionId(payload);
        if (sessionId) {
          await recordSession(
            binding,
            (ids) => (ids.includes(sessionId) ? ids : [...ids, sessionId]),
            request.log,
          );
        } else {
          request.log.error({ path, status }, "runtime created a session but the response has no id");
        }
      }
      reply.raw.end(payload);
      return reply;
    }

    if (decision.kind === "delete" && isSuccess(status)) {
      const forgotten = decision.sessionId;
      response.once("end", () =>
        recordSession(
          binding,
          (ids) => ids.filter((id) => id !== forgotten),
          request.log,
        ),
      );
    }
    response.pipe(reply.raw);
    return reply;
  });
};

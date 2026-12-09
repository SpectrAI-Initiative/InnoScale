import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { mayAccessBinding } from "../binding/access";
import { SandboxError } from "../broker/errors";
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
import {
  arrived,
  ask,
  basicAuth,
  carryOver,
  CLIENT_ONLY,
  createdSessionId,
  isSuccess,
  jsonObject,
  plainObject,
  readBody,
  READ_LIMIT,
  send,
  targetFor,
  type Headers,
} from "./upstream";

export interface GatewayPluginOptions {
  authenticate: AppDeps["authenticate"];
  runtimeSessions: AppDeps["runtimeSessions"];
  runtime: RuntimeTarget;
  /** Per-sandbox address. Absent means every binding uses `runtime`. */
  runtimeFor?: AppDeps["runtimeFor"];
  /** Triggered when forwarding to the runtime fails at the network layer. */
  onRuntimeUnreachable?: AppDeps["onRuntimeUnreachable"];
}

type Log = FastifyRequest["log"];

/**
 * `/api/opencode/*`: passes the browser's OpenCode requests to the runtime
 * unchanged, after proving three things per request: who the caller is, which
 * product session the request belongs to, and that both the route and the
 * runtime session it names are the binding's. The workspace directory and the
 * runtime's credentials come from the binding and the configuration, never
 * from the browser.
 */
export const gatewayPlugin: FastifyPluginAsync<GatewayPluginOptions> = async (app, options) => {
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

  /** The browser's headers without anything that identifies the browser, plus the runtime's directory and credentials. */
  function headersFor(incoming: IncomingHttpHeaders, directory: string, runtime: RuntimeTarget): Headers {
    const headers = carryOver(incoming, CLIENT_ONLY);
    headers["x-opencode-directory"] = encodeURIComponent(directory);
    for (const [name, value] of Object.entries(runtime.extraHeaders ?? {})) headers[name] = value;
    if (runtime.password) headers["authorization"] = basicAuth(runtime.password);
    return headers;
  }

  function runtimeOf(binding: RuntimeSession): Promise<RuntimeTarget> {
    return options.runtimeFor ? options.runtimeFor(binding) : Promise.resolve(options.runtime);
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
    runtime: RuntimeTarget,
    headers: Headers,
    log: Log,
  ): Promise<boolean> {
    if (binding.opencodeSessionIds.includes(sessionId)) return true;

    // Not being able to ask the runtime at all is not a decision about the session.
    const response = await ask(
      targetFor(runtime, `/api/session/${encodeURIComponent(sessionId)}`, binding.directory),
      "GET",
      readableHeaders(headers),
    );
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

    let runtime: RuntimeTarget;
    try {
      runtime = await runtimeOf(binding);
    } catch (error) {
      if (reply.raw.destroyed) return reply;
      request.log.error({ err: error, productSessionId }, "runtime is not reachable");
      if (error instanceof SandboxError) {
        return reply.code(error.httpStatus).send({ error: error.message, code: error.code });
      }
      return reply.code(502).send({ error: "Agent runtime is unavailable" });
    }
    const headers = headersFor(request.headers, binding.directory, runtime);
    async function unavailable(pathForLog: string, error: unknown, label: string, bindingForNotify: RuntimeSession, reply: import("fastify").FastifyReply) {
      if (reply.raw.destroyed) return reply;
      request.log.error({ err: error, path: pathForLog }, label);
      await options.onRuntimeUnreachable?.(bindingForNotify);
      return reply.code(502).send({ error: "Agent runtime is unavailable" });
    }

    if ("sessionId" in decision) {
      // An unrecorded session needs a lookup. Not being able to ask the runtime
      // is not "this session is not yours": the browser is told the runtime is
      // down, so a retry makes sense once it is back.
      let admitted: boolean;
      try {
        admitted = await admitsSession(decision.sessionId, binding, runtime, headers, request.log);
      } catch (error) {
        return unavailable(path, error, "runtime lookup failed", binding, reply);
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

    const upstreamRequest = send(
      targetFor(runtime, forwardedPath, binding.directory, incoming.search),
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
      return unavailable(path, error, "runtime request failed", binding, reply);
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

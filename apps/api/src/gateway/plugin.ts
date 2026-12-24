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
import { tokensToCredits } from "@/lib/billing/credits";
import { settleCompletedUsage } from "@/lib/billing/ledger";
import {
  isBillableOutcome,
  readSessionUsage,
  totalTokens,
  type SessionUsage,
} from "./usage-meter";

// Background settlement polls until the runtime goes idle (turn finished),
// then charges the full delta once. Long reasoning turns can run for minutes;
// waiting on the prompt response's `end` misses tokens written afterwards.
const SETTLE_POLL_MS = 2_000;
const SETTLE_MAX_WAIT_MS = 20 * 60 * 1_000;
const SETTLE_STABLE_TICKS = 2;
const SETTLE_MAX_NULL_POLLS = 5;
const TURN_HEARTBEAT_INTERVAL_MS = 30_000;
/** Highest cumulative billable total already charged per runtime session. */
const lastSettledTotal = new Map<string, number>();

export interface GatewayPluginOptions {
  authenticate: AppDeps["authenticate"];
  runtimeSessions: AppDeps["runtimeSessions"];
  runtime: RuntimeTarget;
  /** Per-sandbox address. Absent means every binding uses `runtime`. */
  runtimeFor?: AppDeps["runtimeFor"];
  /** Triggered when forwarding to the runtime fails at the network layer. */
  onRuntimeUnreachable?: AppDeps["onRuntimeUnreachable"];
  /** Triggered when a prompt/command turn begins (marks sandbox busy). */
  onTurnStart?: AppDeps["onTurnStart"];
  /** Triggered periodically while tokens grow so long turns do not look silent to reapIdle. */
  onTurnHeartbeat?: AppDeps["onTurnHeartbeat"];
  /** Triggered when a prompt/command turn ends, fails, or hits fallback timeout (marks sandbox idle). */
  onTurnEnd?: AppDeps["onTurnEnd"];
  /** Poll interval while waiting for idle (default SETTLE_POLL_MS). */
  settlePollMs?: number;
  /** Safety timeout before force-clearing busy state if idle never arrives (default SETTLE_MAX_WAIT_MS). */
  turnBusyTimeoutMs?: number;
  /** Consecutive unreachable usage polls before releasing busy early (default 5). */
  settleMaxNullPolls?: number;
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
  const settlePollMs = options.settlePollMs ?? SETTLE_POLL_MS;
  const turnBusyTimeoutMs = options.turnBusyTimeoutMs ?? SETTLE_MAX_WAIT_MS;
  const settleMaxNullPolls = Math.max(1, options.settleMaxNullPolls ?? SETTLE_MAX_NULL_POLLS);
  const activeTurns = new Map<string, { turnId: number; timer: NodeJS.Timeout }>();
  let nextTurnId = 0;
  let closed = false;

  app.addHook("onClose", async () => {
    closed = true;
    for (const entry of activeTurns.values()) clearTimeout(entry.timer);
    activeTurns.clear();
  });

  async function finishTurn(
    binding: RuntimeSession,
    expectedTurnId: number | undefined,
    log: Log,
  ): Promise<void> {
    const current = activeTurns.get(binding.productSessionId);
    if (expectedTurnId !== undefined && (!current || current.turnId !== expectedTurnId)) {
      return;
    }
    if (current) {
      clearTimeout(current.timer);
      activeTurns.delete(binding.productSessionId);
    }
    try {
      await options.onTurnEnd?.({ productSessionId: binding.productSessionId });
    } catch (error) {
      log.warn({ err: error, productSessionId: binding.productSessionId }, "gateway onTurnEnd hook failed");
    }
  }

  async function beginTurn(binding: RuntimeSession, log: Log): Promise<number> {
    const turnId = ++nextTurnId;
    const previous = activeTurns.get(binding.productSessionId);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      void finishTurn(binding, turnId, log);
    }, turnBusyTimeoutMs);
    timer.unref();
    activeTurns.set(binding.productSessionId, { turnId, timer });
    try {
      await options.onTurnStart?.({ productSessionId: binding.productSessionId });
    } catch (error) {
      log.warn({ err: error, productSessionId: binding.productSessionId }, "gateway onTurnStart hook failed");
    }
    return turnId;
  }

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

  /** Cumulative token counters + idle timestamp of a runtime session. */
  async function sessionUsage(
    sessionId: string,
    binding: RuntimeSession,
    headers: Headers,
    runtime: RuntimeTarget,
  ): Promise<SessionUsage | null> {
    try {
      const response = await ask(
        targetFor(runtime, `/api/session/${encodeURIComponent(sessionId)}`, binding.directory),
        "GET",
        readableHeaders(headers),
      );
      if (response.statusCode !== 200) {
        response.resume();
        return null;
      }
      const body = await readBody(response, READ_LIMIT);
      return body === null ? null : readSessionUsage(jsonObject(body));
    } catch {
      return null;
    }
  }

  /**
   * Settle one prompt turn in the background. Polls the session until the
   * runtime reports idle AFTER this turn started (generation finished), then
   * charges the delta up to the final cumulative total — once. A short stable
   * window lets the last token writes land before we freeze the total. Falls
   * back to the last observed total if idle never arrives (crash / timeout).
   */
  async function settleTurn(args: {
    sessionId: string;
    binding: RuntimeSession;
    headers: Headers;
    runtime: RuntimeTarget;
    userId: string;
    startedAt: number;
    beforeIdle: number | null;
    beforeTotal: number;
    log: Log;
  }) {
    const { sessionId, binding, headers, runtime, userId, startedAt, beforeIdle, log, beforeTotal: baselineTotal } = args;
    // Never double-charge tokens already settled for this session (e.g. a
    // retried prompt or two overlapping requests).
    let beforeTotal = Math.max(baselineTotal, lastSettledTotal.get(sessionId) ?? 0);

    const deadline = Date.now() + Math.min(SETTLE_MAX_WAIT_MS, turnBusyTimeoutMs);
    let finalTotal = beforeTotal;
    let stable = 0;
    let consecutiveNulls = 0;
    let lastHeartbeatAt = Date.now();
    let lastOutcome: string | undefined;
    while (!closed && Date.now() < deadline) {
      const usage = await sessionUsage(sessionId, binding, headers, runtime);
      if (usage) {
        consecutiveNulls = 0;
        lastOutcome = usage.outcome ?? lastOutcome;
        const total = totalTokens(usage.tokens);
        // Compare same-origin sandbox timestamps whenever beforeIdle was read before
        // forwarding, so clock skew between control plane and sandbox never pins `busy`.
        const finished = beforeIdle !== null ? usage.idle > beforeIdle : usage.idle >= startedAt;
        if (total > finalTotal) {
          finalTotal = total;
          stable = 0;
          const now = Date.now();
          if (now - lastHeartbeatAt >= TURN_HEARTBEAT_INTERVAL_MS) {
            lastHeartbeatAt = now;
            void options.onTurnHeartbeat?.({ productSessionId: binding.productSessionId });
          }
        } else if (finished) {
          stable += 1;
        }
        // idle reached with a stable counter => the turn is truly complete.
        if (finished && stable >= SETTLE_STABLE_TICKS) break;
      } else {
        consecutiveNulls += 1;
        if (consecutiveNulls >= settleMaxNullPolls) {
          log.warn({ productSessionId: binding.productSessionId, sessionId, consecutiveNulls }, "runtime session unreachable during settle; releasing turn");
          await options.onRuntimeUnreachable?.(binding);
          break;
        }
      }
      await new Promise((resolve) => {
        const handle = setTimeout(resolve, settlePollMs);
        handle.unref();
      });
    }
    if (closed) return;

    // The outcome lands with the final idle event, slightly after tokens stop
    // growing. Re-read once so an interrupted/failed turn is not charged.
    const endUsage = await sessionUsage(sessionId, binding, headers, runtime);
    if (endUsage?.outcome) lastOutcome = endUsage.outcome;
    if (!isBillableOutcome(lastOutcome)) {
      // Still advance the watermark so a later turn is not charged for this
      // turn's tokens, but charge nothing for a turn with no usable answer.
      const spentTotal = Math.max(finalTotal, lastSettledTotal.get(sessionId) ?? 0);
      lastSettledTotal.set(sessionId, spentTotal);
      log.info({ userId, sessionId, outcome: lastOutcome, total: spentTotal }, "gateway turn not charged (non-billable outcome)");
      return;
    }

    finalTotal = Math.max(finalTotal, lastSettledTotal.get(sessionId) ?? 0);
    const tokens = finalTotal - beforeTotal;
    if (tokens <= 0) return;
    const credits = tokensToCredits(tokens);
    await settleCompletedUsage(
      userId,
      `gateway-turn:${sessionId}:${finalTotal}`,
      { tokens, credits },
      new AbortController().signal,
      `opencode:${sessionId}`,
    );
    lastSettledTotal.set(sessionId, finalTotal);
    log.info({ userId, sessionId, tokens, credits, total: finalTotal }, "gateway turn settled");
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
      if (!(error instanceof SandboxError && [402, 403, 429].includes(error.httpStatus))) {
        await options.onRuntimeUnreachable?.(binding);
      }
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

    // A prompt turn is the billable unit. Snapshot the session's cumulative
    // tokens before forwarding, then settle the delta once the runtime has
    // finished the turn. The userId comes from the authenticated caller, never
    // from the browser-supplied body; opencode itself holds no user identity.
    const lowerPath = path.toLowerCase();
    const isPrompt =
      method === "POST" &&
      decision.kind === "session" &&
      (lowerPath.endsWith("/prompt") || lowerPath.endsWith("/command"));
    const isInterrupt =
      method === "POST" &&
      decision.kind === "session" &&
      (lowerPath.endsWith("/interrupt") || lowerPath.endsWith("/abort"));
    const billableSessionId = isPrompt && "sessionId" in decision ? decision.sessionId : null;
    // A turn started now; only idle timestamps at/after this point count as
    // its completion, so an earlier idle cannot settle the turn prematurely.
    const turnStartedAt = Date.now();
    // Snapshot cumulative tokens BEFORE forwarding, so tokens written during
    // this turn are all counted. Read failure degrades to 0 (the idle-based
    // final counter still bounds the charge).
    const beforeUsage = billableSessionId
      ? await sessionUsage(billableSessionId, binding, headers, runtime)
      : null;
    const beforeIdle = beforeUsage ? beforeUsage.idle : null;
    const beforeTotal = beforeUsage ? totalTokens(beforeUsage.tokens) : 0;

    // Mark the sandbox busy before forwarding so idle-TTL reap or quota yield
    // cannot reclaim the instance while a turn is starting or running (U32).
    const activeTurnId = isPrompt ? await beginTurn(binding, request.log) : undefined;

    const upstreamRequest = send(
      targetFor(runtime, forwardedPath, binding.directory, incoming.search),
      method,
      intercept ? readableHeaders(headers) : headers,
      outgoing,
    );
    // A prompt starts an agent turn that must outlive the browser connection:
    // refreshing the page or switching tabs closes the fetch/socket, but the
    // user expects the answer to keep being produced and to be there on return.
    // Destroying the upstream prompt request here aborts opencode's in-flight
    // turn (the "relay client went away / upstream request was aborted" storm),
    // so the answer dies the moment the browser disconnects. Keep the upstream
    // alive for prompts — the background settleTurn already owns billing and
    // the next page's poll + SSE re-subscription will pick the result back up.
    // The event stream and all other routes still tear down with the browser.
    let browserGoneForPrompt = false;
    let promptResponse: IncomingMessage | undefined;
    reply.raw.once("close", () => {
      if (reply.raw.writableFinished || !billableSessionId) {
        if (!reply.raw.writableFinished) upstreamRequest.destroy();
        return;
      }
      // Browser left mid-prompt. Keep the upstream turn running and drain its
      // response so backpressure cannot stall opencode; swallow the socket's
      // late writes instead of letting them crash the process (EPIPE).
      browserGoneForPrompt = true;
      if (promptResponse) promptResponse.resume();
    });
    reply.raw.on("error", () => {
      // EPIPE on a socket the browser already closed — the turn is still live
      // upstream and settleTurn still owns its billing.
    });

    let response: IncomingMessage;
    try {
      response = await arrived(upstreamRequest);
    } catch (error) {
      if (activeTurnId !== undefined) {
        await finishTurn(binding, activeTurnId, request.log);
      }
      return unavailable(path, error, "runtime request failed", binding, reply);
    }
    if (billableSessionId) {
      promptResponse = response;
      if (browserGoneForPrompt) response.resume();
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

    if (isInterrupt && isSuccess(status)) {
      void finishTurn(binding, undefined, request.log);
    }

    if (activeTurnId !== undefined && !isSuccess(status)) {
      void finishTurn(binding, activeTurnId, request.log);
    }

    if (billableSessionId && isSuccess(status)) {
      // Settlement is a side channel and never touches the browser response.
      // Start it as soon as the runtime accepts the prompt — NOT on the
      // response's `end`, which never fires when the user aborts/stops a turn
      // (exactly the turns that still consumed tokens). The task polls the
      // session to completion and charges the full delta once, so long
      // generations are no longer truncated to the first 30s of tokens.
      void (async () => {
        try {
          await settleTurn({
            sessionId: billableSessionId,
            binding,
            headers,
            runtime,
            userId: auth.user.id,
            startedAt: turnStartedAt,
            beforeIdle,
            beforeTotal,
            log: request.log,
          });
        } finally {
          if (activeTurnId !== undefined) {
            await finishTurn(binding, activeTurnId, request.log);
          }
        }
      })().catch((error) => {
        request.log.error({ err: error, sessionId: billableSessionId }, "gateway turn settlement failed");
      });
    }

    // If the browser already left, response was resumed above (drained) — do
    // not pipe into the dead socket. Otherwise stream to the live browser.
    if (!browserGoneForPrompt) response.pipe(reply.raw);
    return reply;
  });
};

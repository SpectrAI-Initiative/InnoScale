import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { mayAccessBinding } from "../binding/access";
import { SandboxError, SandboxPausedError, SandboxStoppedError } from "../broker/errors";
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
  RuntimeUnreachable,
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
/** Per-poll upstream timeout so a stalled TCP socket cannot hang settlement. */
const SETTLE_POLL_TIMEOUT_MS = 10_000;
/** Consecutive genuine unreachable polls (~30s at 2s intervals) before giving up. */
const SETTLE_MAX_UNREACHABLE_POLLS = 15;
/** Periodic runtime/token refresh during multi-minute turns (under AGS 5m refresh window). */
const SETTLE_TARGET_REFRESH_MS = 4 * 60 * 1_000;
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
  /** A prompt turn starts: the host becomes 运行中 and cannot be yielded. */
  onTurnStart?: AppDeps["onTurnStart"];
  /** The prompt turn ended (idle, failed, unreachable or timed out): the host is 待命中. */
  onTurnEnd?: AppDeps["onTurnEnd"];
  /** Poll interval while waiting for the turn to go idle (tests shorten it). */
  settlePollMs?: number;
  /** Consecutive unreachable polls before settlement reports runtime unreachable (tests shorten it). */
  settleMaxUnreachablePolls?: number;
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
  const maxUnreachablePolls = options.settleMaxUnreachablePolls ?? SETTLE_MAX_UNREACHABLE_POLLS;
  const activeTurns = new Map<string, number>();

  /** Host activity hooks never fail a request. */
  async function turnHook(hook: AppDeps["onTurnStart"], productSessionId: string, log: Log, label: string) {
    if (!hook) return;
    try {
      await hook({ productSessionId });
    } catch (error) {
      log.warn({ err: error, productSessionId }, label);
    }
  }

  async function startTurn(productSessionId: string, log: Log) {
    const prev = activeTurns.get(productSessionId) ?? 0;
    activeTurns.set(productSessionId, prev + 1);
    if (prev === 0) {
      await turnHook(options.onTurnStart, productSessionId, log, "gateway onTurnStart hook failed");
    }
  }

  async function endTurn(productSessionId: string, log: Log) {
    const prev = activeTurns.get(productSessionId) ?? 0;
    if (prev <= 0) return;
    if (prev === 1) {
      activeTurns.delete(productSessionId);
      await turnHook(options.onTurnEnd, productSessionId, log, "gateway onTurnEnd hook failed");
    } else {
      activeTurns.set(productSessionId, prev - 1);
    }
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

  type SessionUsageResult =
    | { kind: "ok"; usage: SessionUsage }
    | { kind: "not_ready" }
    | { kind: "auth_error" }
    | { kind: "gone" }
    | { kind: "unreachable" };

  type SessionActiveState = "running" | "inactive" | "auth_error" | "unreachable" | "unknown";

  async function askWithTimeout(
    target: URL,
    method: string,
    headers: Headers,
    timeoutMs = SETTLE_POLL_TIMEOUT_MS,
  ): Promise<IncomingMessage> {
    const req = send(target, method, headers);
    req.on("error", () => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        arrived(req),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`runtime poll timed out after ${timeoutMs}ms`);
            req.destroy();
            reject(err);
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      throw new RuntimeUnreachable(error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function pollRuntimeJson(
    target: URL,
    headers: Headers,
    timeoutMs = SETTLE_POLL_TIMEOUT_MS,
  ): Promise<{ status: number; json: Record<string, unknown> | null } | "unreachable"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let response: IncomingMessage | undefined;
    try {
      response = await askWithTimeout(target, "GET", readableHeaders(headers), timeoutMs);
      const status = response.statusCode ?? 502;
      if (status !== 200) {
        response.resume();
        return { status, json: null };
      }
      const body = await Promise.race([
        readBody(response, READ_LIMIT),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            response?.destroy();
            reject(new Error(`runtime poll body timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
      return { status, json: body === null ? null : jsonObject(body) };
    } catch {
      return "unreachable";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Cumulative token counters + idle timestamp of a runtime session. */
  async function sessionUsageState(
    sessionId: string,
    binding: RuntimeSession,
    headers: Headers,
    runtime: RuntimeTarget,
  ): Promise<SessionUsageResult> {
    const polled = await pollRuntimeJson(
      targetFor(runtime, `/api/session/${encodeURIComponent(sessionId)}`, binding.directory),
      headers,
    );
    if (polled === "unreachable") return { kind: "unreachable" };
    if (polled.status === 401 || polled.status === 403) return { kind: "auth_error" };
    if (polled.status === 404 || polled.status === 410) return { kind: "gone" };
    if (polled.status >= 500) return { kind: "unreachable" };
    if (polled.status !== 200) return { kind: "not_ready" };
    if (polled.json === null) return { kind: "unreachable" };
    const usage = readSessionUsage(polled.json);
    return usage ? { kind: "ok", usage } : { kind: "not_ready" };
  }

  /** Authoritative OpenCode active-run check (`GET /api/session/active`). */
  async function sessionActiveState(
    sessionId: string,
    binding: RuntimeSession,
    headers: Headers,
    runtime: RuntimeTarget,
  ): Promise<SessionActiveState> {
    const polled = await pollRuntimeJson(
      targetFor(runtime, "/api/session/active", binding.directory),
      headers,
    );
    if (polled === "unreachable") return "unreachable";
    if (polled.status === 401 || polled.status === 403) return "auth_error";
    if (polled.status >= 500) return "unreachable";
    if (polled.status !== 200 || !polled.json) return "unknown";
    const data = polled.json.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return "unknown";
    const entry = (data as Record<string, unknown>)[sessionId];
    if (entry && typeof entry === "object" && (entry as { type?: unknown }).type === "running") {
      return "running";
    }
    return "inactive";
  }

  /**
   * Settle one prompt turn in the background. Polls both OpenCode's active-run
   * state and the session usage endpoint until generation completes, then
   * charges the delta up to the final cumulative total — once. Refreshes runtime
   * targets/tokens on auth failure or long runs, ignores intentional pauses/stops,
   * and only triggers onRuntimeUnreachable after sustained unreachable polls.
   */
  async function settleTurn(args: {
    sessionId: string;
    binding: RuntimeSession;
    incomingHeaders: Headers;
    headers: Headers;
    runtime: RuntimeTarget;
    userId: string;
    startedAt: number;
    /** Runtime idle timestamp read before forwarding; compares on the sandbox clock. */
    beforeIdle: number | null;
    beforeTotal: number;
    log: Log;
  }) {
    const {
      sessionId,
      binding,
      incomingHeaders,
      headers,
      runtime,
      userId,
      startedAt,
      beforeIdle,
      log,
      beforeTotal: baselineTotal,
    } = args;
    // Never double-charge tokens already settled for this session (e.g. a
    // retried prompt or two overlapping requests).
    let beforeTotal = Math.max(baselineTotal, lastSettledTotal.get(sessionId) ?? 0);

    const deadline = Date.now() + SETTLE_MAX_WAIT_MS;
    let currentRuntime = runtime;
    let currentHeaders = headers;
    let lastRefreshAt = Date.now();
    let finalTotal = beforeTotal;
    let stable = 0;
    let unreachables = 0;
    let gonePolls = 0;
    let observedRunning = false;
    let intentionallyStopped = false;
    let lastOutcome: string | undefined;

    async function refreshTarget(): Promise<"ok" | "stopped" | "starting" | "error"> {
      if (!options.runtimeFor) return "ok";
      try {
        const nextRuntime = await runtimeOf(binding);
        currentRuntime = nextRuntime;
        currentHeaders = headersFor(incomingHeaders, binding.directory, nextRuntime);
        lastRefreshAt = Date.now();
        return "ok";
      } catch (error) {
        if (error instanceof SandboxPausedError || error instanceof SandboxStoppedError) {
          return "stopped";
        }
        if (error instanceof SandboxError && error.code === "sandbox_starting") {
          return "starting";
        }
        return "error";
      }
    }

    while (Date.now() < deadline) {
      if (Date.now() - lastRefreshAt >= SETTLE_TARGET_REFRESH_MS) {
        const refreshed = await refreshTarget();
        if (refreshed === "stopped") {
          intentionallyStopped = true;
          break;
        }
      }

      let usage = await sessionUsageState(sessionId, binding, currentHeaders, currentRuntime);
      let active = await sessionActiveState(sessionId, binding, currentHeaders, currentRuntime);

      if (usage.kind === "auth_error" || active === "auth_error") {
        const refreshed = await refreshTarget();
        if (refreshed === "stopped") {
          intentionallyStopped = true;
          break;
        }
        if (refreshed === "ok") {
          usage = await sessionUsageState(sessionId, binding, currentHeaders, currentRuntime);
          active = await sessionActiveState(sessionId, binding, currentHeaders, currentRuntime);
        } else if (refreshed === "starting") {
          unreachables = 0;
          stable = 0;
          await new Promise((resolve) => setTimeout(resolve, settlePollMs));
          continue;
        }
      }

      if (active === "running") {
        observedRunning = true;
      }

      if (usage.kind === "unreachable" || usage.kind === "auth_error" || active === "auth_error") {
        const refreshed = await refreshTarget();
        if (refreshed === "stopped") {
          intentionallyStopped = true;
          break;
        }
        if (refreshed === "starting") {
          unreachables = 0;
          stable = 0;
          await new Promise((resolve) => setTimeout(resolve, settlePollMs));
          continue;
        }
        unreachables += 1;
        gonePolls = 0;
        if (unreachables >= maxUnreachablePolls) {
          log.warn(
            { sessionId, productSessionId: binding.productSessionId, unreachables },
            "runtime unreachable during settle; ending turn",
          );
          await options.onRuntimeUnreachable?.(binding);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, settlePollMs));
        continue;
      }

      unreachables = 0;

      if (usage.kind === "gone") {
        const refreshed = await refreshTarget();
        if (refreshed === "stopped") {
          intentionallyStopped = true;
          break;
        }
        gonePolls += 1;
        if (active === "running") {
          stable = 0;
          gonePolls = 0;
        } else if (gonePolls >= SETTLE_STABLE_TICKS) {
          log.warn(
            { sessionId, productSessionId: binding.productSessionId },
            "runtime session gone during settle; ending turn",
          );
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, settlePollMs));
        continue;
      }

      gonePolls = 0;

      if (usage.kind === "not_ready") {
        // Session exists upstream without token counters yet (e.g. brand-new
        // session before the first assistant write). Never mark unreachable.
        if (active === "running" || active === "unreachable") {
          stable = 0;
        } else if (observedRunning && active === "inactive") {
          stable += 1;
          if (stable >= SETTLE_STABLE_TICKS) break;
        }
        await new Promise((resolve) => setTimeout(resolve, settlePollMs));
        continue;
      }

      const currentUsage = usage.usage;
      lastOutcome = currentUsage.outcome ?? lastOutcome;
      const total = totalTokens(currentUsage.tokens);

      if (active === "running" || active === "unreachable") {
        if (total > finalTotal) finalTotal = total;
        stable = 0;
        await new Promise((resolve) => setTimeout(resolve, settlePollMs));
        continue;
      }

      // Same-clock comparison when possible, so control-plane/sandbox clock
      // skew can never pin a host as 运行中 or end a turn early.
      const idleReached = beforeIdle
        ? currentUsage.idle > beforeIdle
        : currentUsage.idle >= startedAt;
      const finished = idleReached || (observedRunning && active === "inactive");
      if (total > finalTotal) {
        finalTotal = total;
        stable = 0;
      } else if (finished) {
        stable += 1;
      } else {
        stable = 0;
      }
      // idle/inactive reached with a stable counter => the turn is truly complete.
      if (finished && stable >= SETTLE_STABLE_TICKS) break;

      await new Promise((resolve) => setTimeout(resolve, settlePollMs));
    }

    // The outcome lands with the final idle event, slightly after tokens stop
    // growing. Re-read once so an interrupted/failed turn is not charged.
    if (!intentionallyStopped) {
      const endUsage = await sessionUsageState(sessionId, binding, currentHeaders, currentRuntime);
      if (endUsage.kind === "ok" && endUsage.usage.outcome) {
        lastOutcome = endUsage.usage.outcome;
      }
    }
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
      if (error instanceof SandboxError) {
        const expectedState =
          error instanceof SandboxStoppedError ||
          error instanceof SandboxPausedError ||
          error.code === "sandbox_starting";
        if (expectedState) {
          request.log.info({ code: error.code, productSessionId }, "runtime is not active");
        } else {
          request.log.error({ err: error, productSessionId }, "runtime is not reachable");
        }
        return reply.code(error.httpStatus).send({ error: error.message, code: error.code });
      }
      request.log.error({ err: error, productSessionId }, "runtime is not reachable");
      return reply.code(502).send({ error: "Agent runtime is unavailable" });
    }
    const headers = headersFor(request.headers, binding.directory, runtime);
    async function unavailable(pathForLog: string, error: unknown, label: string, bindingForNotify: RuntimeSession, reply: import("fastify").FastifyReply) {
      if (reply.raw.destroyed) return reply;
      if (options.runtimeFor) {
        try {
          await runtimeOf(bindingForNotify);
        } catch (stateError) {
          if (
            stateError instanceof SandboxStoppedError ||
            stateError instanceof SandboxPausedError ||
            (stateError instanceof SandboxError && stateError.code === "sandbox_starting")
          ) {
            request.log.info(
              { code: stateError.code, path: pathForLog, productSessionId: bindingForNotify.productSessionId },
              "runtime became inactive during request",
            );
            return reply.code(stateError.httpStatus).send({ error: stateError.message, code: stateError.code });
          }
        }
      }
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
    const isPrompt =
      method === "POST" && decision.kind === "session" && path.toLowerCase().endsWith("/prompt");
    const billableSessionId = isPrompt && "sessionId" in decision ? decision.sessionId : null;
    // A turn started now; only idle timestamps at/after this point count as
    // its completion, so an earlier idle cannot settle the turn prematurely.
    const turnStartedAt = Date.now();
    // Snapshot cumulative tokens BEFORE forwarding, so tokens written during
    // this turn are all counted. Read failure degrades to 0 (the idle-based
    // final counter still bounds the charge).
    const beforeUsageResult = billableSessionId
      ? await sessionUsageState(billableSessionId, binding, headers, runtime)
      : null;
    const beforeUsage = beforeUsageResult?.kind === "ok" ? beforeUsageResult.usage : null;
    const beforeTotal = beforeUsage ? totalTokens(beforeUsage.tokens) : 0;
    const beforeIdle = beforeUsage && beforeUsage.idle > 0 ? beforeUsage.idle : null;
    const incomingHeaders = carryOver(request.headers, CLIENT_ONLY);
    // The host is 运行中 from before the runtime sees the prompt, so a
    // concurrent `continue` of another conversation cannot yield it mid-start.
    if (billableSessionId) {
      await startTurn(binding.productSessionId, request.log);
    }
    const endTurnHook = () => endTurn(binding.productSessionId, request.log);

    const upstreamUrl = targetFor(runtime, forwardedPath, binding.directory, incoming.search);
    const upstreamHeaders = intercept ? readableHeaders(headers) : headers;
    let activeUpstreamRequest = send(upstreamUrl, method, upstreamHeaders, outgoing);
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
        if (!reply.raw.writableFinished) activeUpstreamRequest.destroy();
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
      try {
        response = await arrived(activeUpstreamRequest);
      } catch (firstError) {
        if (!activeUpstreamRequest.reusedSocket || reply.raw.destroyed || reply.raw.writableEnded) {
          throw firstError;
        }
        request.log.warn({ err: firstError, path }, "stale upstream socket detected; retrying request once");
        activeUpstreamRequest = send(upstreamUrl, method, upstreamHeaders, outgoing);
        response = await arrived(activeUpstreamRequest);
      }
    } catch (error) {
      if (billableSessionId) await endTurnHook();
      return unavailable(path, error, "runtime request failed", binding, reply);
    }
    if (billableSessionId) {
      promptResponse = response;
      if (browserGoneForPrompt) response.resume();
    }

    const status = response.statusCode ?? 502;
    const isEventStream = String(response.headers["content-type"] ?? "")
      .toLowerCase()
      .includes("text/event-stream");
    reply.hijack();
    reply.raw.writeHead(status, response.statusMessage, carryOver(response.headers, []));
    const closeUpstreamReply = () => {
      if (isEventStream) {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
      } else {
        reply.raw.destroy();
      }
    };
    response.once("error", closeUpstreamReply);
    response.once("close", () => {
      if (!response.complete && !reply.raw.writableFinished) closeUpstreamReply();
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

    if (billableSessionId && isSuccess(status)) {
      // Settlement is a side channel and never touches the browser response.
      // Start it as soon as the runtime accepts the prompt — NOT on the
      // response's `end`, which never fires when the user aborts/stops a turn
      // (exactly the turns that still consumed tokens). The task polls the
      // session to completion and charges the full delta once, so long
      // generations are no longer truncated to the first 30s of tokens.
      void settleTurn({
        sessionId: billableSessionId,
        binding,
        incomingHeaders,
        headers,
        runtime,
        userId: auth.user.id,
        startedAt: turnStartedAt,
        beforeIdle,
        beforeTotal,
        log: request.log,
      })
        .catch((error) => {
          request.log.error({ err: error, sessionId: billableSessionId }, "gateway turn settlement failed");
        })
        // Whatever happened to billing, the turn is over: the host is 待命中 again.
        .finally(() => void endTurnHook());
    } else if (billableSessionId) {
      await endTurnHook();
    }

    // If the browser already left, response was resumed above (drained) — do
    // not pipe into the dead socket. Otherwise stream to the live browser.
    if (!browserGoneForPrompt) response.pipe(reply.raw);
    return reply;
  });
};

import type { IncomingMessage } from "node:http";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { mayAccessBinding } from "../binding/access";
import { waitForWebSearch } from "../binding/search-ready";
import { promptAttachments, withAttachmentNote } from "./attachments";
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
import { createGatewayTurnRunner, type GatewayTurnRunner } from "./turn-runner";
import {
  arrived,
  ask,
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
import { totalTokens } from "./usage-meter";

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
  /** Optional shared turn runner so Gateway and background queue share ref-counts and settle watermarks. */
  turnRunner?: GatewayTurnRunner;
  /** Puts a prompt's inline attachments on the sandbox's filesystem. */
  stagePromptFiles?: AppDeps["stagePromptFiles"];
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
  const runner =
    options.turnRunner ??
    createGatewayTurnRunner({
      runtime: options.runtime,
      runtimeFor: options.runtimeFor,
      onRuntimeUnreachable: options.onRuntimeUnreachable,
      onTurnStart: options.onTurnStart,
      onTurnEnd: options.onTurnEnd,
      settlePollMs: options.settlePollMs,
      settleMaxUnreachablePolls: options.settleMaxUnreachablePolls,
    });
  const { runtimeOf, headersFor, readableHeaders, startTurn, endTurn, usageBeforePrompt, settleTurn } = runner;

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

    // Only the first-party history reader can switch to L1. Never synthesize
    // an empty OpenCode transcript or replay writes on transport failure.
    const canReadArchive = method === "GET" &&
      request.headers["x-innoscale-history-fallback"] === "l1" &&
      "sessionId" in decision && binding.opencodeSessionIds.includes(decision.sessionId) &&
      path === `/api/session/${decision.sessionId}/message`;
    const useArchive = () => reply.header("cache-control", "no-store")
      .header("x-innoscale-history-fallback", "l1").code(204).send();

    let runtime: RuntimeTarget;
    try {
      runtime = await runtimeOf(binding);
    } catch (error) {
      if (reply.raw.destroyed) return reply;
      if (error instanceof SandboxError) {
        if (canReadArchive && (error instanceof SandboxStoppedError || error instanceof SandboxPausedError)) {
          return useArchive();
        }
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
      // A killed container can reset an in-flight history read before the
      // broker observes its exit. Probe first, then check the persisted state.
      if (canReadArchive) await options.onRuntimeUnreachable?.(bindingForNotify);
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
            if (canReadArchive && (stateError instanceof SandboxStoppedError || stateError instanceof SandboxPausedError)) {
              return useArchive();
            }
            return reply.code(stateError.httpStatus).send({ error: stateError.message, code: stateError.code });
          }
        }
      }
      request.log.error({ err: error, path: pathForLog }, label);
      if (!canReadArchive) await options.onRuntimeUnreachable?.(bindingForNotify);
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
    const isPrompt =
      method === "POST" && decision.kind === "session" && path.toLowerCase().endsWith("/prompt");
    // The browser sends attachments inline as data URLs: the runtime shows them
    // to the model but writes nothing, so a prompt that names its files ("the
    // two .gb files", "images/01-….png") is unanswerable until the bytes are on
    // disk. Stage them under the session's working directory first, then tell
    // the model where they went. Best-effort on purpose: this is the billable
    // path, and a sandbox that refuses a write must not cost the user a turn.
    if (isPrompt && options.stagePromptFiles) {
      const parsed = jsonObject(body);
      const files = parsed ? promptAttachments(parsed) : [];
      if (parsed && files.length) {
        try {
          const written = await options.stagePromptFiles({
            productSessionId: binding.productSessionId,
            directory: binding.directory,
            files,
          });
          if (written.length) {
            // `files` stays in the body: images are the model's vision input.
            parsed.text = withAttachmentNote(parsed.text, written);
            json = parsed;
          }
        } catch (error) {
          request.log.warn(
            { err: error, productSessionId: binding.productSessionId, files: files.length },
            "gateway could not stage the prompt's attachments; forwarding it unchanged",
          );
        }
      }
    }
    if (json) outgoing = Buffer.from(JSON.stringify(json));

    // A prompt turn is the billable unit. Snapshot the session's cumulative
    // tokens before forwarding, then settle the delta once the runtime has
    // finished the turn. The userId comes from the authenticated caller, never
    // from the browser-supplied body; opencode itself holds no user identity.
    const billableSessionId = isPrompt && "sessionId" in decision ? decision.sessionId : null;
    if (isPrompt) await waitForWebSearch(runtime, binding.directory, request.log);
    // A command (`/compact`, a template) runs a model turn as well. It is not
    // billed here, but its sandbox is busy until the turn is over.
    const isTurn = isPrompt || (method === "POST" && decision.kind === "session" && path.toLowerCase().endsWith("/command"));
    // A turn started now; only idle timestamps at/after this point count as
    // its completion, so an earlier idle cannot settle the turn prematurely.
    const turnStartedAt = Date.now();
    // Snapshot cumulative tokens BEFORE forwarding, so tokens written during
    // this turn are all counted. Read failure degrades to 0 (the idle-based
    // final counter still bounds the charge).
    const beforeUsageResult = billableSessionId
      ? await usageBeforePrompt(billableSessionId, binding, headers, runtime)
      : null;
    const beforeUsage = beforeUsageResult?.kind === "ok" ? beforeUsageResult.usage : null;
    const beforeTotal = beforeUsage ? totalTokens(beforeUsage.tokens) : 0;
    const beforeIdle = beforeUsage && beforeUsage.idle > 0 ? beforeUsage.idle : null;
    const incomingHeaders = carryOver(request.headers, CLIENT_ONLY);
    // The host is 运行中 from before the runtime sees the prompt, so a
    // concurrent `continue` of another conversation cannot yield it mid-start.
    // A command turn (compact and friends) is not billed but still runs in the
    // sandbox, so it marks the host 运行中 too; the counter is balanced below.
    if (isTurn) {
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
        // A reused socket can reset after the runtime has started a turn.
        if (isTurn || !activeUpstreamRequest.reusedSocket || reply.raw.destroyed || reply.raw.writableEnded) {
          throw firstError;
        }
        request.log.warn({ err: firstError, path }, "stale upstream socket detected; retrying request once");
        activeUpstreamRequest = send(upstreamUrl, method, upstreamHeaders, outgoing);
        response = await arrived(activeUpstreamRequest);
      }
    } catch (error) {
      if (isTurn) await endTurnHook();
      return unavailable(path, error, "runtime request failed", binding, reply);
    }
    if (billableSessionId) {
      promptResponse = response;
      if (browserGoneForPrompt) response.resume();
    }

    const status = response.statusCode ?? 502;
    // AGS can return an HTTP error instead of resetting the socket when a
    // lease ends mid-read. Only an authorized, explicitly opted-in transcript
    // reader may switch to L1, and only after confirming this runtime is gone.
    if (canReadArchive && options.runtimeFor && (status === 404 || status === 502)) {
      let replaced = false;
      try {
        const latest = await options.runtimeSessions.findByProductSessionId(productSessionId);
        if (latest && mayAccessBinding(auth, latest)) {
          replaced = latest.sandboxId !== binding.sandboxId;
          if (!replaced) {
            const current = await runtimeOf(latest);
            replaced = current.sandboxId !== runtime.sandboxId || current.baseUrl !== runtime.baseUrl;
          }
        }
      } catch (error) {
        replaced = error instanceof SandboxStoppedError || error instanceof SandboxPausedError;
      }
      if (replaced || reply.raw.destroyed) {
        response.resume();
        return reply.raw.destroyed ? reply : useArchive();
      }
    }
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
      //
      // The same task ends the sandbox's busy time. Marking it busy is what
      // keeps it from being paused for quota while this turn runs.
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
    } else if (isTurn) {
      // No settlement follows a command, so its turn ends as soon as the runtime
      // has answered: startTurn/endTurn are ref-counted and must balance.
      await endTurnHook();
    }

    // If the browser already left, response was resumed above (drained) — do
    // not pipe into the dead socket. Otherwise stream to the live browser.
    if (!browserGoneForPrompt) response.pipe(reply.raw);
    return reply;
  });
};

import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { FastifyBaseLogger } from "fastify";
import { tokensToCredits } from "@/lib/billing/credits";
import { waitForWebSearch } from "../binding/search-ready";
import { settleCompletedUsage } from "@/lib/billing/ledger";
import { SandboxError, SandboxPausedError, SandboxStoppedError } from "../broker/errors";
import type { AppDeps, RuntimeTarget } from "../deps";
import type { RuntimeSession } from "../runtime-sessions";
import {
  arrived,
  basicAuth,
  carryOver,
  CLIENT_ONLY,
  isSuccess,
  jsonObject,
  ownHeaders,
  plainObject,
  readBody,
  READ_LIMIT,
  RuntimeUnreachable,
  send,
  targetFor,
  type Headers,
} from "./upstream";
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
const PROGRESS_SYNC_MIN_INTERVAL_MS = 3_000;
const PROMPT_RETRY_DELAY_MS = 600;

export interface TurnLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export type SessionUsageResult =
  | { kind: "ok"; usage: SessionUsage }
  | { kind: "not_ready" }
  | { kind: "auth_error" }
  | { kind: "gone" }
  | { kind: "unreachable" };

export type SessionActiveState = "running" | "inactive" | "auth_error" | "unreachable" | "unknown";

export interface GatewayTurnRunnerOptions {
  runtime: RuntimeTarget;
  runtimeFor?: AppDeps["runtimeFor"];
  onRuntimeUnreachable?: AppDeps["onRuntimeUnreachable"];
  onTurnStart?: AppDeps["onTurnStart"];
  onTurnEnd?: AppDeps["onTurnEnd"];
  /** Best-effort incremental L1 transcript sync while a multi-step turn is still running. */
  onTurnProgress?: (binding: { productSessionId: string }) => Promise<void>;
  /** Minimum interval between mid-turn L1 progress syncs (defaults to 3s). */
  progressSyncMinIntervalMs?: number;
  /** Deadline for the queued prompt receipt, independent of model execution time. */
  promptAckTimeoutMs?: number;
  settlePollMs?: number;
  settleMaxUnreachablePolls?: number;
}

export interface SettleTurnArgs {
  sessionId: string;
  binding: RuntimeSession;
  incomingHeaders: Headers;
  headers: Headers;
  runtime: RuntimeTarget;
  userId: string;
  startedAt: number;
  beforeIdle: number | null;
  beforeTotal: number;
  log: FastifyBaseLogger | TurnLogger;
}

export interface DispatchInternalPromptArgs {
  messageId: string;
  beforeSubmit?: () => Promise<boolean>;
  binding: RuntimeSession;
  opencodeSessionId: string;
  prompt: string;
  userId: string;
  log: FastifyBaseLogger | TurnLogger;
}

export interface GatewayTurnRunner {
  runtimeOf(binding: RuntimeSession): Promise<RuntimeTarget>;
  headersFor(incoming: IncomingHttpHeaders, directory: string, runtime: RuntimeTarget): Headers;
  readableHeaders(headers: Headers): Headers;
  startTurn(productSessionId: string, log: FastifyBaseLogger | TurnLogger): Promise<void>;
  endTurn(productSessionId: string, log: FastifyBaseLogger | TurnLogger): Promise<void>;
  usageBeforePrompt(
    sessionId: string,
    binding: RuntimeSession,
    headers: Headers,
    runtime: RuntimeTarget,
  ): Promise<SessionUsageResult>;
  sessionActiveState(
    sessionId: string,
    binding: RuntimeSession,
    headers: Headers,
    runtime: RuntimeTarget,
  ): Promise<SessionActiveState>;
  settleTurn(args: SettleTurnArgs): Promise<void>;
  dispatchInternalPrompt(args: DispatchInternalPromptArgs): Promise<void>;
}

/**
 * Shared turn lifecycle, billing settlement, and internal prompt dispatcher
 * used by both interactive Gateway forwarding and offline queue dispatch.
 */
export function createGatewayTurnRunner(options: GatewayTurnRunnerOptions): GatewayTurnRunner {
  const settlePollMs = options.settlePollMs ?? SETTLE_POLL_MS;
  const maxUnreachablePolls = options.settleMaxUnreachablePolls ?? SETTLE_MAX_UNREACHABLE_POLLS;
  const progressSyncMinIntervalMs = options.progressSyncMinIntervalMs ?? PROGRESS_SYNC_MIN_INTERVAL_MS;
  const activeTurns = new Map<string, number>();
  const lastSettledTotal = new Map<string, number>();
  // A subsequent prompt can arrive while the previous turn is still waiting
  // for stable counters. Freeze that turn at the last pre-dispatch snapshot,
  // before the runtime can add tokens or replace its completion outcome.
  type PendingSettlement = { idleFloor: number; boundary?: SessionUsage };
  const pending = new Map<string, PendingSettlement>();

  async function usageBeforePrompt(...args: Parameters<typeof sessionUsageState>) {
    const previous = pending.get(args[0]);
    const result = await sessionUsageState(...args);
    if (previous && result.kind === "ok" && result.usage.idle > previous.idleFloor) {
      previous.boundary ??= result.usage;
    }
    return result;
  }

  async function turnHook(
    hook: AppDeps["onTurnStart"],
    productSessionId: string,
    log: FastifyBaseLogger | TurnLogger,
    label: string,
  ) {
    if (!hook) return;
    try {
      await hook({ productSessionId });
    } catch (error) {
      log.warn({ err: error, productSessionId }, label);
    }
  }

  async function startTurn(productSessionId: string, log: FastifyBaseLogger | TurnLogger) {
    const prev = activeTurns.get(productSessionId) ?? 0;
    activeTurns.set(productSessionId, prev + 1);
    if (prev === 0) {
      await turnHook(options.onTurnStart, productSessionId, log, "gateway onTurnStart hook failed");
    }
  }

  async function endTurn(productSessionId: string, log: FastifyBaseLogger | TurnLogger) {
    const prev = activeTurns.get(productSessionId) ?? 0;
    if (prev <= 0) return;
    if (prev === 1) {
      activeTurns.delete(productSessionId);
      await turnHook(options.onTurnEnd, productSessionId, log, "gateway onTurnEnd hook failed");
    } else {
      activeTurns.set(productSessionId, prev - 1);
    }
  }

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

  function readableHeaders(headers: Headers): Headers {
    return { ...headers, "accept-encoding": "identity" };
  }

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

  async function settleTurn(args: SettleTurnArgs): Promise<void> {
    const turn = { idleFloor: args.beforeIdle ?? args.startedAt - 1 };
    pending.set(args.sessionId, turn);
    try {
      await pollAndSettle(args, turn);
    } finally {
      if (pending.get(args.sessionId) === turn) pending.delete(args.sessionId);
    }
  }

  async function pollAndSettle(args: SettleTurnArgs, turn: PendingSettlement): Promise<void> {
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
    const beforeTotal = Math.max(baselineTotal, lastSettledTotal.get(sessionId) ?? 0);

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
    let lastProgressSyncAt = 0;
    let lastSyncedTotal = beforeTotal;
    let progressSyncInFlight = false;

    const triggerProgressSync = (observedTotal: number, forcePeriodic: boolean) => {
      if (!options.onTurnProgress || progressSyncInFlight) return;
      const nowMs = Date.now();
      const elapsed = nowMs - lastProgressSyncAt;
      const tokenAdvanced = observedTotal > lastSyncedTotal;
      if (!tokenAdvanced && (!forcePeriodic || elapsed < progressSyncMinIntervalMs * 2)) return;
      if (elapsed < progressSyncMinIntervalMs) return;
      progressSyncInFlight = true;
      lastProgressSyncAt = nowMs;
      lastSyncedTotal = Math.max(lastSyncedTotal, observedTotal);
      void options
        .onTurnProgress({ productSessionId: binding.productSessionId })
        .catch((error) => {
          log.warn({ err: error, productSessionId: binding.productSessionId }, "mid-turn L1 progress sync failed");
        })
        .finally(() => {
          progressSyncInFlight = false;
        });
    };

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

    while (!turn.boundary && Date.now() < deadline) {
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
        if (active === "running" || active === "unreachable") {
          stable = 0;
          if (active === "running") triggerProgressSync(finalTotal, true);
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
        if (active === "running") triggerProgressSync(finalTotal, true);
        stable = 0;
        await new Promise((resolve) => setTimeout(resolve, settlePollMs));
        continue;
      }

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
      if (finished && stable >= SETTLE_STABLE_TICKS) break;

      await new Promise((resolve) => setTimeout(resolve, settlePollMs));
    }

    if (!intentionallyStopped && !turn.boundary) {
      const endUsage = await sessionUsageState(sessionId, binding, currentHeaders, currentRuntime);
      if (endUsage.kind === "ok" && endUsage.usage.outcome) {
        lastOutcome = endUsage.usage.outcome;
      }
    }
    if (turn.boundary) {
      finalTotal = totalTokens(turn.boundary.tokens);
      lastOutcome = turn.boundary.outcome;
    }
    if (!isBillableOutcome(lastOutcome)) {
      const spentTotal = Math.max(finalTotal, lastSettledTotal.get(sessionId) ?? 0);
      lastSettledTotal.set(sessionId, spentTotal);
      log.info({ userId, sessionId, outcome: lastOutcome, total: spentTotal }, "gateway turn not charged (non-billable outcome)");
      return;
    }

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
    lastSettledTotal.set(sessionId, Math.max(finalTotal, lastSettledTotal.get(sessionId) ?? 0));
    log.info({ userId, sessionId, tokens, credits, total: finalTotal }, "gateway turn settled");
  }

  async function dispatchInternalPrompt({
    binding,
    opencodeSessionId,
    messageId,
    prompt,
    userId,
    log,
    beforeSubmit,
  }: DispatchInternalPromptArgs): Promise<void> {
    const runtime = await runtimeOf(binding);
    const headers = ownHeaders(runtime, binding.directory);
    const promptHeaders: Headers = { ...headers, "content-type": "application/json" };
    await waitForWebSearch(runtime, binding.directory, log);
    const beforeUsageResult = await usageBeforePrompt(opencodeSessionId, binding, headers, runtime);
    const beforeUsage = beforeUsageResult.kind === "ok" ? beforeUsageResult.usage : null;
    const beforeTotal = beforeUsage ? totalTokens(beforeUsage.tokens) : 0;
    const beforeIdle = beforeUsage && beforeUsage.idle > 0 ? beforeUsage.idle : null;
    const targetUrl = targetFor(
      runtime,
      `/api/session/${encodeURIComponent(opencodeSessionId)}/prompt`,
      binding.directory,
    );
    const body = Buffer.from(JSON.stringify({ id: messageId, text: prompt }));

    if (beforeSubmit && !await beforeSubmit()) return;
    // Flip host to busy BEFORE dispatching `/prompt` so UI/queue cannot preempt it.
    await startTurn(binding.productSessionId, log);

    const turnStartedAt = Date.now();
    // A runtime can persist the prompt and then leave its HTTP socket open
    // without ever returning headers. Bound even the initial connection phase.
    const postOnce = async () => {
      const request = send(targetUrl, "POST", promptHeaders, body);
      const deadline = setTimeout(() => {
        request.destroy(new Error("Queued prompt acknowledgement timed out"));
      }, options.promptAckTimeoutMs ?? SETTLE_POLL_TIMEOUT_MS);
      try {
        return await arrived(request);
      } finally {
        clearTimeout(deadline);
      }
    };
    try {
      let response: IncomingMessage | undefined;
      try {
        response = await postOnce();
      } catch (error) {
        // A failed connection before the HTTP exchange is safe to retry once.
        // A reset after writing the POST is not proof that delivery failed.
        if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") {
          await new Promise(resolve => setTimeout(resolve, PROMPT_RETRY_DELAY_MS));
          response = await postOnce().catch(() => undefined);
        }
      }
      const status = response?.statusCode ?? 502;
      response?.on("error", () => undefined);
      response?.resume();
      if (!isSuccess(status)) {
        if (status < 500 && status !== 408) {
          throw new Error(`Runtime refused internal prompt (${status})`);
        }
        // 2.4.3 preserves the caller's ID from inbox acceptance to history.
        // An identical concurrent turn (or a clock skew) must not decide billing.
        const sessionPath = `/api/session/${encodeURIComponent(opencodeSessionId)}`;
        const history = targetFor(runtime, `${sessionPath}/message/${encodeURIComponent(messageId)}`, binding.directory);
        const inbox = targetFor(runtime, `${sessionPath}/inbox`, binding.directory);
        let delivered = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt) await new Promise(resolve => setTimeout(resolve, PROMPT_RETRY_DELAY_MS));
          const result = await pollRuntimeJson(history, headers, 2000);
          if (result === "unreachable") continue;
          if (result.status === 200) {
            const user = plainObject(result.json?.data);
            delivered = user.type === "user" && user.id === messageId && user.text === prompt;
          } else if (result.status === 404) {
            // Accepted but waiting for the runtime to consume its inbox.
            const pending = await pollRuntimeJson(inbox, headers, 2000);
            const items = pending !== "unreachable" && pending.status === 200 && pending.json?.data;
            delivered = Array.isArray(items) && items.some(item => item?.sessionID === opencodeSessionId &&
              item.type === "user" && item.id === messageId && item.payload?.text === prompt);
          }
          if (delivered) break;
        }
        if (!delivered) {
          throw new SandboxError("Cannot confirm queued prompt delivery", "submission_unknown", 502);
        }
        log.warn({ sessionId: opencodeSessionId, status }, "confirmed queued prompt by runtime message ID");
      }
    } catch (error) {
      await endTurn(binding.productSessionId, log);
      throw error;
    }

    void settleTurn({
      sessionId: opencodeSessionId,
      binding,
      incomingHeaders: {},
      headers,
      runtime,
      userId,
      startedAt: turnStartedAt,
      beforeIdle,
      beforeTotal,
      log,
    })
      .catch((error) => {
        log.error({ err: error, sessionId: opencodeSessionId }, "internal prompt turn settlement failed");
      })
      .finally(() => void endTurn(binding.productSessionId, log));
  }

  return {
    runtimeOf,
    headersFor,
    readableHeaders,
    startTurn,
    endTurn,
    usageBeforePrompt,
    sessionActiveState,
    settleTurn,
    dispatchInternalPrompt,
  };
}

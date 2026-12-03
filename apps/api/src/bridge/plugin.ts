import { createUIMessageStream, pipeUIMessageStreamToResponse, type UIMessage, type UIMessageStreamWriter } from "ai";
import type { FastifyBaseLogger, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { checkWorkspacePathsAccess } from "@/lib/auth/workspace-access";
import { resolveSelectableModel } from "@/lib/ai/models";
import { authenticateRequest } from "../auth";
import type { Config } from "../config";
import { OpenCodeClient, OpenCodeError } from "../opencode/client";
import { OpenCodeEventHub } from "../opencode/event-hub";
import { readSse } from "../opencode/sse";
import type { ModelRef, OpenCodeEvent } from "../opencode/types";
import { updateRuntimeSession, findRuntimeSession, type RuntimeSessionRow } from "../runtime-sessions";
import { countAssistantTurns, extractNewInput, nonRetryable } from "./new-input";
import { ensureRuntimeSession, KeyedMutex, newMessageId } from "./session";
import { TurnTranslator } from "./translator";

/** How often a quiet turn is checked against the runtime (stuck forms, finished runs). */
const IDLE_CHECK_MS = 20_000;
const FORM_CANCEL_MESSAGE = "InnoScale cannot answer questions in this version.";

export interface BridgeDeps {
  client: OpenCodeClient;
  hub: OpenCodeEventHub;
  /** Tests shorten the quiet-turn check. */
  idleMs?: number;
}

export interface BridgePluginOptions {
  config: Config;
  /** Tests inject a client and hub wired to a fake OpenCode server. */
  deps?: Partial<BridgeDeps>;
}

const RequestSchema = z.object({
  messages: z.array(
    z
      .object({
        id: z.string().optional(),
        role: z.enum(["user", "assistant", "system"]),
        parts: z.array(z.object({ type: z.string() }).passthrough()).default([]),
      })
      .passthrough(),
  ),
  workspaceId: z.string().min(1),
  cwd: z.string().min(1),
  // The only session key the UI sends; it is the product-side key of the mapping.
  sessionCreatedAt: z.string().min(1),
  trigger: z.string().optional(),
  llmProvider: z.string().optional(),
  llmModel: z.string().optional(),
  skillId: z.string().optional(),
});

/** The UI-facing `scireasoner` entry is served by DeepSeek V4 Pro, as in the legacy route. */
const SCIREASONER_RUNTIME_MODEL = "deepseek-v4-pro";

export function resolveRuntimeModel(
  provider: string | undefined,
  model: string | undefined,
  runtimeProviderId: string,
): ModelRef {
  const selected = resolveSelectableModel(provider, model);
  const id = selected.providerId === "scireasoner" ? SCIREASONER_RUNTIME_MODEL : selected.modelId;
  return { providerID: runtimeProviderId, id };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

interface TurnInput {
  client: OpenCodeClient;
  hub: OpenCodeEventHub;
  mapping: RuntimeSessionRow;
  directory: string;
  text: string;
  messageId: string;
  writer: UIMessageStreamWriter;
  signal: AbortSignal;
  log: FastifyBaseLogger;
  idleMs: number;
}

async function runTurn(input: TurnInput): Promise<void> {
  const { client, hub, mapping, directory, text, messageId, writer, signal, log } = input;
  const sessionId = mapping.opencodeSessionId;
  const translator = new TurnTranslator(writer.write, messageId);
  let prompted = false;
  // Resume point for the per-session log replay. The replay only happens
  // when the runtime persists events, which `opencode serve` does not: against
  // a real runtime the log stream stays empty and the turn ends without output.
  let lastSeq = Number(mapping.lastEventSeq) || 0;
  let lastEventAt = Date.now();

  // Permission asks have no UI in v1: answer them so the turn cannot stall.
  const unsubscribe = hub.subscribe(sessionId, (event) => {
    if (event.type === "permission.asked") {
      const requestID = event.data.id;
      if (typeof requestID === "string") {
        void client.replyPermission(sessionId, directory, requestID, "once").catch(() => undefined);
        return;
      }
    }
    translator.onEphemeral(event);
  });

  const logAbort = new AbortController();
  // Resolved by the watcher when the runtime reports the session idle, or
  // immediately when the browser goes away.
  const finished = deferred();
  const abortLog = () => {
    logAbort.abort();
    finished.resolve();
  };
  signal.addEventListener("abort", abortLog, { once: true });

  const watcher = setInterval(() => {
    if (Date.now() - lastEventAt < input.idleMs) return;
    lastEventAt = Date.now();
    void (async () => {
      const active = await client.listActiveSessions().catch((): Record<string, unknown> => ({}));
      if (!active[sessionId]) {
        finished.resolve();
        return;
      }
      // A pending form means a tool is blocked on an answer nobody can give.
      for (const form of await client.listPendingForms(sessionId, directory).catch(() => [])) {
        await client.cancelForm(sessionId, directory, form.id, FORM_CANCEL_MESSAGE).catch(() => undefined);
      }
    })();
  }, input.idleMs);

  const decide = async () => {
    // Called once the replay reached the live watermark.
    const active = await client.listActiveSessions();
    if (active[sessionId]) {
      // The UI retried while the previous turn was still running: attach instead of prompting again.
      log.info({ sessionId }, "attaching to a running agent turn");
      return;
    }
    try {
      await client.prompt(sessionId, directory, { text });
      prompted = true;
      await updateRuntimeSession(mapping.id, { turnCount: mapping.turnCount + 1 });
    } catch (error) {
      if (error instanceof OpenCodeError && error.status === 409) return;
      throw error;
    }
  };

  const consume = async () => {
    const response = await client.streamSessionLog(sessionId, directory, lastSeq, logAbort.signal);
    if (!response.ok || !response.body) {
      throw new OpenCodeError(response.status, "session log", await response.text().catch(() => ""));
    }
    for await (const message of readSse(response.body, logAbort.signal)) {
      let event: unknown;
      try {
        event = JSON.parse(message.data);
      } catch {
        continue;
      }
      if (!isRecord(event)) continue;
      lastEventAt = Date.now();
      if (event.type === "log.synced") {
        await decide();
        continue;
      }
      if (!isRecord(event.durable)) continue;
      lastSeq = Math.max(lastSeq, Number(event.durable.seq) || 0);
      translator.onDurable(event as unknown as OpenCodeEvent);
      if (translator.outcome) return;
    }
  };

  try {
    await Promise.race([consume(), finished.promise]);
  } catch (error) {
    // createUIMessageStream turns the rejection into an error chunk for the
    // browser; record the cause here because that path only logs the wrapper.
    log.error({ err: error, sessionId }, "agent turn stream failed");
    throw error;
  } finally {
    clearInterval(watcher);
    signal.removeEventListener("abort", abortLog);
    logAbort.abort();
    unsubscribe();
    translator.close();
    // The browser disconnecting means "stop": halt the run this request started.
    if (prompted && !translator.outcome) {
      void client.interrupt(sessionId, directory).catch(() => undefined);
    }
    void updateRuntimeSession(mapping.id, {
      lastEventSeq: String(lastSeq),
      state: translator.outcome ?? "idle",
    }).catch(() => undefined);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * `POST /bridge/agent`: the OpenCode-backed implementation of `POST /api/agent`.
 * The Next app hands the request over here when `AGENT_RUNTIME=opencode`.
 */
export const bridgePlugin: FastifyPluginAsync<BridgePluginOptions> = async (app, options) => {
  const { config } = options;
  if (!config.OPENCODE_PASSWORD) {
    throw new Error("OPENCODE_PASSWORD is required when AGENT_RUNTIME=opencode");
  }
  const client =
    options.deps?.client ?? new OpenCodeClient({ baseUrl: config.OPENCODE_BASE_URL, password: config.OPENCODE_PASSWORD });
  const hub = options.deps?.hub ?? new OpenCodeEventHub(client, app.log);
  hub.start();
  app.addHook("onClose", async () => {
    await hub.stop();
  });
  const locks = new KeyedMutex();

  app.post("/agent", async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = await authenticateRequest(request);
    if (!auth) return reply.code(401).send({ error: "Unauthorized" });

    const parsed = RequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: nonRetryable(parsed.error.issues.map((i) => i.message).join("; ")) });
    }
    const body = parsed.data;
    if (body.skillId) {
      return reply.code(400).send({ error: nonRetryable("技能在 OpenCode 运行时下暂不支持。") });
    }

    const access = await checkWorkspacePathsAccess(auth, [body.cwd]);
    if (!access.ok) return reply.code(403).send({ error: "Path access denied" });
    const directory = access.canonicalPaths[0];

    const input = extractNewInput(body.messages as UIMessage[]);
    if (!input.ok) return reply.code(input.status).send({ error: input.message });

    const model = resolveRuntimeModel(body.llmProvider, body.llmModel, config.OPENCODE_PROVIDER_ID);
    const key = {
      workspaceId: body.workspaceId,
      ownerUserId: auth.user.id,
      productSessionKey: body.sessionCreatedAt,
    };

    let mapping: RuntimeSessionRow;
    try {
      const expectedTurns = countAssistantTurns(input.history);
      mapping = await locks.run(`${body.workspaceId}:${auth.user.id}:${body.sessionCreatedAt}`, async () => {
        const existing = await findRuntimeSession(key);
        const runtimeIsAhead = existing !== null && existing.turnCount === expectedTurns + 1;
        const active = runtimeIsAhead ? await client.listActiveSessions().catch((): Record<string, unknown> => ({})) : {};
        return ensureRuntimeSession({
          client,
          key,
          directory,
          model,
          history: input.history,
          runtimeId: config.OPENCODE_RUNTIME_ID,
          runtimePin: config.OPENCODE_RUNTIME_PIN,
          tolerateTurnMismatch: runtimeIsAhead && Boolean(active[existing.opencodeSessionId]),
        });
      });
    } catch (error) {
      request.log.error({ err: error }, "agent runtime is unavailable");
      return reply.code(502).send({ error: "Agent runtime is unavailable" });
    }

    // The browser disconnecting (stop button, page close) must stop the run.
    const abort = new AbortController();
    reply.raw.once("close", () => abort.abort());

    const messageId = newMessageId();
    const stream = createUIMessageStream({
      generateId: () => messageId,
      onError: (error) => {
        request.log.error({ err: error }, "agent turn failed");
        return "Agent turn failed";
      },
      execute: async ({ writer }) => {
        await runTurn({
          client,
          hub,
          mapping,
          directory,
          text: input.text,
          messageId,
          writer,
          signal: abort.signal,
          log: request.log,
          idleMs: options.deps?.idleMs ?? IDLE_CHECK_MS,
        });
      },
    });

    reply.hijack();
    pipeUIMessageStreamToResponse({
      response: reply.raw,
      status: 200,
      headers: { "cache-control": "no-cache", "x-accel-buffering": "no" },
      stream,
    });
  });
};

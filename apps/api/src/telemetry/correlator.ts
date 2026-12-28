import type {
  OpenCodeProjectedMessage,
  SessionTelemetryContext,
  TelemetryEvent,
  TelemetryEventType,
  TurnCorrelatorState,
} from "./types";

export const MAX_PROMPT_BYTES = 16 * 1024;
export const MAX_TOOL_INPUT_BYTES = 16 * 1024;
export const MAX_ERROR_MESSAGE_BYTES = 4 * 1024;
export const MAX_SHELL_COMMAND_BYTES = 4 * 1024;

export function createEmptyCorrelatorState(): TurnCorrelatorState {
  return {
    emittedEventIds: [],
    nextSeq: 0,
  };
}

export function parseCorrelatorState(raw: string | null | undefined): TurnCorrelatorState {
  if (!raw) return createEmptyCorrelatorState();
  try {
    const parsed = JSON.parse(raw) as Partial<TurnCorrelatorState> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return createEmptyCorrelatorState();
    }
    const emittedEventIds = Array.isArray(parsed.emittedEventIds)
      ? parsed.emittedEventIds
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    const nextSeq =
      typeof parsed.nextSeq === "number" && Number.isFinite(parsed.nextSeq) && parsed.nextSeq >= 0
        ? Math.trunc(parsed.nextSeq)
        : 0;
    const settledId = isRecord(parsed.settled) ? asString(parsed.settled.messageId) : undefined;
    const settledAtMs = isRecord(parsed.settled) ? asNumber(parsed.settled.atMs) : undefined;
    const pending = Array.isArray(parsed.pendingChildSessionIds)
      ? parsed.pendingChildSessionIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    return {
      emittedEventIds,
      nextSeq,
      ...(settledId && settledAtMs !== undefined
        ? { settled: { messageId: settledId, atMs: settledAtMs } }
        : {}),
      ...(pending.length > 0 ? { pendingChildSessionIds: pending } : {}),
    };
  } catch {
    return createEmptyCorrelatorState();
  }
}

export function truncateUtf8(
  value: string,
  maxBytes: number,
): { text: string; originalBytes: number; truncated: boolean } {
  const buf = Buffer.from(value, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text: value, originalBytes: buf.byteLength, truncated: false };
  }
  if (maxBytes <= 0) {
    return { text: "", originalBytes: buf.byteLength, truncated: true };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString("utf8"),
    originalBytes: buf.byteLength,
    truncated: true,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseTimeMs(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

function parseOptionalTimeMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return undefined;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "{}";
  } catch {
    return "{}";
  }
}

function estimateBase64Bytes(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (b64.endsWith("==")) padding = 2;
  else if (b64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function extractModel(raw: unknown): { modelProvider?: string; modelId?: string } {
  if (!isRecord(raw)) return {};
  return {
    modelProvider: asString(raw.providerID) ?? asString(raw.provider),
    modelId: asString(raw.id) ?? asString(raw.modelID) ?? asString(raw.model),
  };
}

function extractTokenFields(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const fields: Record<string, string> = {};
  const input = asNumber(raw.input);
  const output = asNumber(raw.output);
  const reasoning = asNumber(raw.reasoning);
  if (input !== undefined) fields.tokens_input = String(input);
  if (output !== undefined) fields.tokens_output = String(output);
  if (reasoning !== undefined) fields.tokens_reasoning = String(reasoning);
  if (isRecord(raw.cache)) {
    const read = asNumber(raw.cache.read);
    const write = asNumber(raw.cache.write);
    if (read !== undefined) fields.tokens_cache_read = String(read);
    if (write !== undefined) fields.tokens_cache_write = String(write);
  }
  return fields;
}

function extractErrorDetails(raw: unknown): {
  errorType?: string;
  errorStatus?: number;
  errorMessage: string;
  errorTruncated: boolean;
} {
  if (!isRecord(raw)) {
    return { errorMessage: "", errorTruncated: false };
  }
  const errorType = asString(raw.type);
  const errorStatus = asNumber(raw.status);
  const message = typeof raw.message === "string" ? raw.message : "";
  const truncated = truncateUtf8(message, MAX_ERROR_MESSAGE_BYTES);
  return {
    errorType,
    errorStatus,
    errorMessage: truncated.text,
    errorTruncated: truncated.truncated,
  };
}

function summarizeToolContent(raw: unknown): { outputBytes: number; outputItems: number } {
  if (Array.isArray(raw)) {
    let outputBytes = 0;
    for (const item of raw) {
      if (typeof item === "string") {
        outputBytes += utf8Bytes(item);
      } else if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        outputBytes += utf8Bytes(item.text);
      } else {
        outputBytes += utf8Bytes(safeJsonStringify(item));
      }
    }
    return { outputBytes, outputItems: raw.length };
  }
  if (typeof raw === "string") {
    return { outputBytes: utf8Bytes(raw), outputItems: 1 };
  }
  return { outputBytes: 0, outputItems: 0 };
}

/** The messages after the settled boundary, in timeline order. */
function unsettledMessages(
  state: TurnCorrelatorState,
  messages: OpenCodeProjectedMessage[],
): OpenCodeProjectedMessage[] {
  const settled = state.settled;
  if (!settled) return messages;
  const index = messages.findIndex((msg) => msg.id === settled.messageId);
  if (index >= 0) return messages.slice(index + 1);
  // A sandbox restored from an older checkpoint may lack the boundary message.
  return messages.filter((msg) => {
    const created = parseOptionalTimeMs(isRecord(msg.time) ? msg.time.created : undefined);
    return created === undefined || created > settled.atMs;
  });
}

/** Why a shell tool call that OpenCode reports as `completed` still failed. */
function shellFailure(
  toolName: string | undefined,
  metadata: Record<string, unknown>,
): { exitCode?: number; errorType?: string } {
  if (toolName !== "shell" && toolName !== "bash") return {};
  const exitCode = asNumber(metadata.exit);
  if (metadata.timeout === true) return { exitCode, errorType: "shell.timeout" };
  return { exitCode, ...(exitCode !== undefined && exitCode !== 0 ? { errorType: "shell.exit" } : {}) };
}

export interface CorrelateOptions {
  /**
   * The runtime is about to be destroyed, so a turn still running never gets
   * its own idle message: close it with this reason.
   */
  closeOpenTurn?: string;
}

export interface CorrelateResult {
  events: TelemetryEvent[];
  /** A turn started and has neither reached idle nor been closed. */
  openTurn: boolean;
  /** Subagent sessions the newly read messages refer to. */
  childSessionIds: string[];
}

/** `correlateMessages` for callers that only need the events. */
export function extractTelemetryFromMessages(
  ctx: SessionTelemetryContext,
  state: TurnCorrelatorState,
  messages: OpenCodeProjectedMessage[],
  nowMs: number = Date.now(),
): TelemetryEvent[] {
  return correlateMessages(ctx, state, messages, nowMs).events;
}

/**
 * Extracts normalized P0 + P1 telemetry events from OpenCode's projected message
 * timeline (`GET /api/session/:id/message`), assigning turn boundaries,
 * skipping everything before `state.settled` and deduplicating the rest
 * against `state.emittedEventIds`.
 */
export function correlateMessages(
  ctx: SessionTelemetryContext,
  state: TurnCorrelatorState,
  messages: OpenCodeProjectedMessage[],
  nowMs: number = Date.now(),
  options: CorrelateOptions = {},
): CorrelateResult {
  const seen = new Set(state.emittedEventIds);
  const out: TelemetryEvent[] = [];
  const childSessionIds = new Set<string>();
  // Ids of the messages walked since the last boundary; dropped once it moves.
  let walkedIds: string[] = [];
  let settled = state.settled;
  // A running shell or compaction reports its end by updating its own message,
  // possibly after an idle, so the boundary must not pass it.
  let boundaryBlocked = false;
  const scopeFields: Record<string, string> = ctx.parentOpencodeSessionId
    ? { agent_scope: "subagent", parent_opencode_session_id: ctx.parentOpencodeSessionId }
    : { agent_scope: "main" };

  const emit = (input: {
    eventId: string;
    eventType: TelemetryEventType;
    timeMs: number;
    turnId: string | null;
    opencodeMessageId: string;
    fields: Record<string, string>;
    payload: Record<string, unknown>;
  }) => {
    walkedIds.push(input.eventId);
    if (seen.has(input.eventId)) return;
    state.nextSeq += 1;
    seen.add(input.eventId);

    out.push({
      eventId: input.eventId,
      schemaVersion: "1",
      eventType: input.eventType,
      timeMs: input.timeMs,
      occurredAt: new Date(input.timeMs).toISOString(),
      env: ctx.env,
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      productSessionId: ctx.productSessionId,
      opencodeSessionId: ctx.opencodeSessionId,
      sandboxId: ctx.sandboxId,
      runtimePin: ctx.runtimePin,
      turnId: input.turnId,
      opencodeSeq: state.nextSeq,
      opencodeEventId: input.opencodeMessageId,
      fields: { ...input.fields, ...scopeFields },
      payload: input.payload,
    });
  };
  const closedEventId = (turnId: string) =>
    `${ctx.opencodeSessionId}:${turnId}:closed:agent.execution.completed`;

  let currentTurnId: string | null = null;
  let turnStartMs: number | null = null;
  let turnExecStartedEmitted = false;

  for (const msg of unsettledMessages(state, messages)) {
    const timeObj = isRecord(msg.time) ? msg.time : {};
    const msgCreatedMs = parseTimeMs(timeObj.created, nowMs);

    switch (msg.type) {
      case "user": {
        currentTurnId = msg.id;
        turnStartMs = msgCreatedMs;
        turnExecStartedEmitted = false;
        // A subagent's prompt was written by the parent agent, not submitted by
        // the user; the parent's agent.tool.called already carries it.
        if (ctx.parentOpencodeSessionId) break;

        const promptRaw = typeof msg.text === "string" ? msg.text : "";
        const prompt = truncateUtf8(promptRaw, MAX_PROMPT_BYTES);

        const rawFiles = Array.isArray(msg.files) ? msg.files : [];
        const attachments = rawFiles.map((file) => {
          const f = isRecord(file) ? file : {};
          const source = isRecord(f.source) ? f.source : {};
          const sourceType = asString(source.type) ?? "unknown";
          const uri = sourceType === "uri" ? asString(source.uri) : undefined;
          const byteLength = typeof f.data === "string" ? estimateBase64Bytes(f.data) : 0;
          return {
            ...(asString(f.name) ? { name: asString(f.name) } : {}),
            mime: asString(f.mime) ?? "application/octet-stream",
            source_type: sourceType,
            ...(uri ? { uri } : {}),
            byte_length: byteLength,
          };
        });

        const agents = Array.isArray(msg.agents)
          ? msg.agents
              .map((a) => (isRecord(a) ? asString(a.name) : undefined))
              .filter((name): name is string => Boolean(name))
          : [];

        const skills = Array.isArray(msg.skills)
          ? msg.skills
              .map((s) => {
                if (!isRecord(s)) return null;
                const id = asString(s.id);
                const name = asString(s.name);
                if (!id && !name) return null;
                return { ...(id ? { id } : {}), ...(name ? { name } : {}) };
              })
              .filter((item): item is { id?: string; name?: string } => item !== null)
          : [];

        emit({
          eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.prompt.submitted`,
          eventType: "agent.prompt.submitted",
          timeMs: msgCreatedMs,
          turnId: currentTurnId,
          opencodeMessageId: msg.id,
          fields: {
            prompt_bytes: String(prompt.originalBytes),
            prompt_truncated: String(prompt.truncated),
            attachment_count: String(attachments.length),
          },
          payload: {
            prompt_text: prompt.text,
            attachments,
            agents,
            skills,
          },
        });
        break;
      }

      case "assistant": {
        if (!currentTurnId) {
          currentTurnId = `turn_${msg.id}`;
          turnStartMs = msgCreatedMs;
          turnExecStartedEmitted = false;
        }
        if (!turnExecStartedEmitted) {
          turnExecStartedEmitted = true;
          emit({
            eventId: `${ctx.opencodeSessionId}:${currentTurnId}:agent.execution.started`,
            eventType: "agent.execution.started",
            timeMs: turnStartMs ?? msgCreatedMs,
            turnId: currentTurnId,
            opencodeMessageId: msg.id,
            fields: { status: "started" },
            payload: {},
          });
        }

        const agentId = asString(msg.agent);
        const { modelProvider, modelId } = extractModel(msg.model);
        const stepCompletedMs = parseOptionalTimeMs(timeObj.completed);

        emit({
          eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.step.started`,
          eventType: "agent.step.started",
          timeMs: msgCreatedMs,
          turnId: currentTurnId,
          opencodeMessageId: msg.id,
          fields: {
            assistant_message_id: msg.id,
            ...(agentId ? { agent_id: agentId } : {}),
            ...(modelProvider ? { model_provider: modelProvider } : {}),
            ...(modelId ? { model_id: modelId } : {}),
          },
          payload: { started_at: msgCreatedMs },
        });

        const contentParts = Array.isArray(msg.content) ? msg.content : [];
        for (const rawPart of contentParts) {
          if (!isRecord(rawPart) || rawPart.type !== "tool") continue;
          const toolCallId = asString(rawPart.id);
          const toolName = asString(rawPart.name);
          const toolState = isRecord(rawPart.state) ? rawPart.state : {};
          const toolStatus = asString(toolState.status);
          const toolMetadata = isRecord(toolState.metadata) ? toolState.metadata : {};
          if (toolName === "subagent") {
            const childId = asString(toolMetadata.sessionID);
            if (childId) childSessionIds.add(childId);
          }
          if (!toolCallId || !toolStatus || toolStatus === "streaming") continue;

          const toolTime = isRecord(rawPart.time) ? rawPart.time : {};
          const toolCreatedMs = parseOptionalTimeMs(toolTime.created);
          const toolRanMs = parseOptionalTimeMs(toolTime.ran);
          const toolCompletedMs = parseOptionalTimeMs(toolTime.completed);
          const calledAtMs = toolRanMs ?? toolCreatedMs ?? msgCreatedMs;
          const executed = Boolean(rawPart.executed);

          const inputJson = safeJsonStringify(toolState.input ?? {});
          const input = truncateUtf8(inputJson, MAX_TOOL_INPUT_BYTES);

          emit({
            eventId: `${ctx.opencodeSessionId}:${msg.id}:${toolCallId}:agent.tool.called`,
            eventType: "agent.tool.called",
            timeMs: calledAtMs,
            turnId: currentTurnId,
            opencodeMessageId: msg.id,
            fields: {
              ...(toolName ? { tool_name: toolName } : {}),
              tool_call_id: toolCallId,
              assistant_message_id: msg.id,
              input_bytes: String(input.originalBytes),
              input_truncated: String(input.truncated),
              executed: String(executed),
            },
            payload: {
              input: input.text,
              ...(toolCreatedMs !== undefined ? { input_started_at: toolCreatedMs } : {}),
            },
          });

          if (toolStatus === "completed" || toolStatus === "error") {
            const finishMs = toolCompletedMs ?? stepCompletedMs ?? calledAtMs;
            const startRef = toolRanMs ?? toolCreatedMs;
            const durationMs = startRef !== undefined ? Math.max(0, finishMs - startRef) : undefined;
            const { outputBytes, outputItems } = summarizeToolContent(toolState.content);
            const metadataKeys = Object.keys(toolMetadata);

            if (toolStatus === "completed") {
              const shell = shellFailure(toolName, toolMetadata);
              emit({
                eventId: `${ctx.opencodeSessionId}:${msg.id}:${toolCallId}:agent.tool.completed`,
                eventType: "agent.tool.completed",
                timeMs: finishMs,
                turnId: currentTurnId,
                opencodeMessageId: msg.id,
                fields: {
                  ...(toolName ? { tool_name: toolName } : {}),
                  tool_call_id: toolCallId,
                  assistant_message_id: msg.id,
                  tool_status: shell.errorType ? "failed" : "success",
                  ...(shell.errorType ? { error_type: shell.errorType } : {}),
                  ...(shell.exitCode !== undefined ? { shell_exit_code: String(shell.exitCode) } : {}),
                  ...(durationMs !== undefined ? { duration_ms: String(durationMs) } : {}),
                  output_bytes: String(outputBytes),
                  output_items: String(outputItems),
                  executed: String(executed),
                },
                payload: {
                  metadata_keys: metadataKeys,
                },
              });
            } else {
              const err = extractErrorDetails(toolState.error);
              emit({
                eventId: `${ctx.opencodeSessionId}:${msg.id}:${toolCallId}:agent.tool.completed`,
                eventType: "agent.tool.completed",
                timeMs: finishMs,
                turnId: currentTurnId,
                opencodeMessageId: msg.id,
                fields: {
                  ...(toolName ? { tool_name: toolName } : {}),
                  tool_call_id: toolCallId,
                  assistant_message_id: msg.id,
                  tool_status: "failed",
                  ...(durationMs !== undefined ? { duration_ms: String(durationMs) } : {}),
                  ...(err.errorType ? { error_type: err.errorType } : {}),
                  output_bytes: String(outputBytes),
                  output_items: String(outputItems),
                  executed: String(executed),
                },
                payload: {
                  error_message: err.errorMessage,
                  error_truncated: err.errorTruncated,
                  ...(err.errorStatus !== undefined ? { error_status: err.errorStatus } : {}),
                  ...(metadataKeys.length > 0 ? { metadata_keys: metadataKeys } : {}),
                },
              });
            }
          }
        }

        if (isRecord(msg.retry)) {
          const attempt = asNumber(msg.retry.attempt);
          const retryAtMs = parseTimeMs(msg.retry.at, msgCreatedMs);
          const err = extractErrorDetails(msg.retry.error);
          emit({
            eventId: `${ctx.opencodeSessionId}:${msg.id}:retry:${attempt ?? 1}:agent.retry.scheduled`,
            eventType: "agent.retry.scheduled",
            timeMs: retryAtMs,
            turnId: currentTurnId,
            opencodeMessageId: msg.id,
            fields: {
              assistant_message_id: msg.id,
              ...(attempt !== undefined ? { retry_attempt: String(attempt) } : {}),
              ...(err.errorType ? { error_type: err.errorType } : {}),
            },
            payload: {
              retry_at: retryAtMs,
              error_message: err.errorMessage,
              error_truncated: err.errorTruncated,
              ...(err.errorStatus !== undefined ? { error_status: err.errorStatus } : {}),
            },
          });
        }

        const finishReason = asString(msg.finish);
        const rawFinish = asString(msg.rawFinish);
        const hasError = isRecord(msg.error);
        if (stepCompletedMs !== undefined || finishReason !== undefined || hasError) {
          const doneMs = stepCompletedMs ?? msgCreatedMs;
          const durationMs = Math.max(0, doneMs - msgCreatedMs);
          const costUsd = asNumber(msg.cost);
          const tokenFields = extractTokenFields(msg.tokens);
          const snapshot = isRecord(msg.snapshot) ? msg.snapshot : {};
          const changedFilesCount = Array.isArray(snapshot.files) ? snapshot.files.length : 0;

          if (hasError) {
            const err = extractErrorDetails(msg.error);
            emit({
              eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.step.completed`,
              eventType: "agent.step.completed",
              timeMs: doneMs,
              turnId: currentTurnId,
              opencodeMessageId: msg.id,
              fields: {
                assistant_message_id: msg.id,
                status: "failed",
                ...(agentId ? { agent_id: agentId } : {}),
                ...(modelProvider ? { model_provider: modelProvider } : {}),
                ...(modelId ? { model_id: modelId } : {}),
                duration_ms: String(durationMs),
                ...(finishReason ? { finish_reason: finishReason } : {}),
                ...(err.errorType ? { error_type: err.errorType } : {}),
                ...(costUsd !== undefined ? { cost_usd: String(costUsd) } : {}),
                ...tokenFields,
                changed_files_count: String(changedFilesCount),
              },
              payload: {
                error_message: err.errorMessage,
                error_truncated: err.errorTruncated,
                ...(err.errorStatus !== undefined ? { error_status: err.errorStatus } : {}),
                ...(rawFinish ? { raw_finish: rawFinish } : {}),
              },
            });
          } else {
            emit({
              eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.step.completed`,
              eventType: "agent.step.completed",
              timeMs: doneMs,
              turnId: currentTurnId,
              opencodeMessageId: msg.id,
              fields: {
                assistant_message_id: msg.id,
                status: "ended",
                ...(agentId ? { agent_id: agentId } : {}),
                ...(modelProvider ? { model_provider: modelProvider } : {}),
                ...(modelId ? { model_id: modelId } : {}),
                duration_ms: String(durationMs),
                ...(finishReason ? { finish_reason: finishReason } : {}),
                ...(costUsd !== undefined ? { cost_usd: String(costUsd) } : {}),
                ...tokenFields,
                changed_files_count: String(changedFilesCount),
              },
              payload: {
                ...(rawFinish ? { raw_finish: rawFinish } : {}),
              },
            });
          }
        }
        break;
      }

      case "compaction": {
        const status = asString(msg.status);
        if (status !== "completed" && status !== "failed") {
          boundaryBlocked = true;
          break;
        }
        const reason = asString(msg.reason) ?? "auto";
        const { modelProvider, modelId } = extractModel(msg.model);
        const costUsd = asNumber(msg.cost);
        const tokenFields = extractTokenFields(msg.tokens);
        const summaryBytes = typeof msg.summary === "string" ? utf8Bytes(msg.summary) : 0;
        const err = status === "failed" ? extractErrorDetails(msg.error) : null;

        emit({
          eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.compaction.ended`,
          eventType: "agent.compaction.ended",
          timeMs: msgCreatedMs,
          turnId: currentTurnId,
          opencodeMessageId: msg.id,
          fields: {
            compaction_reason: reason,
            status,
            ...(modelProvider ? { model_provider: modelProvider } : {}),
            ...(modelId ? { model_id: modelId } : {}),
            ...(costUsd !== undefined ? { cost_usd: String(costUsd) } : {}),
            ...tokenFields,
            summary_bytes: String(summaryBytes),
            ...(err?.errorType ? { error_type: err.errorType } : {}),
          },
          payload: err
            ? {
                error_message: err.errorMessage,
                error_truncated: err.errorTruncated,
                ...(err.errorStatus !== undefined ? { error_status: err.errorStatus } : {}),
              }
            : {},
        });
        break;
      }

      case "skill": {
        const skillId = asString(msg.skill);
        const skillName = asString(msg.name);
        const textBytes = typeof msg.text === "string" ? utf8Bytes(msg.text) : 0;
        emit({
          eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.skill.activated`,
          eventType: "agent.skill.activated",
          timeMs: msgCreatedMs,
          turnId: currentTurnId,
          opencodeMessageId: msg.id,
          fields: {
            ...(skillId ? { skill_id: skillId } : {}),
            ...(skillName ? { skill_name: skillName } : {}),
            text_bytes: String(textBytes),
          },
          payload: {},
        });
        break;
      }

      case "shell": {
        const shellStatus = asString(msg.status);
        if (!shellStatus || shellStatus === "running") {
          boundaryBlocked = true;
          break;
        }
        const completedMs = parseOptionalTimeMs(timeObj.completed) ?? msgCreatedMs;
        const durationMs = Math.max(0, completedMs - msgCreatedMs);
        const cmdRaw = typeof msg.command === "string" ? msg.command : "";
        const cmd = truncateUtf8(cmdRaw, MAX_SHELL_COMMAND_BYTES);
        const output = isRecord(msg.output) ? msg.output : {};
        const outputBytes = asNumber(output.size) ?? 0;
        const outputTruncated = Boolean(output.truncated);
        const shellId = asString(msg.shellID);
        const exitCode = asNumber(msg.exit);

        emit({
          eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.shell.ended`,
          eventType: "agent.shell.ended",
          timeMs: completedMs,
          turnId: currentTurnId,
          opencodeMessageId: msg.id,
          fields: {
            ...(shellId ? { shell_id: shellId } : {}),
            shell_status: shellStatus,
            ...(exitCode !== undefined ? { shell_exit_code: String(exitCode) } : {}),
            duration_ms: String(durationMs),
            output_bytes: String(outputBytes),
            output_truncated: String(outputTruncated),
          },
          payload: {
            command: cmd.text,
            command_bytes: cmd.originalBytes,
            command_truncated: cmd.truncated,
          },
        });
        break;
      }

      case "synthetic": {
        // A background subagent reporting back; it may have worked again since
        // the tool call that started it.
        const metadata = isRecord(msg.metadata) ? msg.metadata : {};
        const childId = metadata.source === "subagent" ? asString(metadata.childID) : undefined;
        if (childId) childSessionIds.add(childId);
        break;
      }

      case "idle": {
        const outcome = asString(msg.outcome) ?? "succeeded";
        const durationMs =
          turnStartMs !== null ? Math.max(0, msgCreatedMs - turnStartMs) : undefined;
        const err = isRecord(msg.error) ? extractErrorDetails(msg.error) : null;

        // Already closed when an earlier sandbox was released mid-turn.
        const closed = currentTurnId !== null && seen.has(closedEventId(currentTurnId));
        if (!closed) emit({
          eventId: `${ctx.opencodeSessionId}:${msg.id}:agent.execution.completed`,
          eventType: "agent.execution.completed",
          timeMs: msgCreatedMs,
          turnId: currentTurnId,
          opencodeMessageId: msg.id,
          fields: {
            status: outcome,
            ...(durationMs !== undefined ? { duration_ms: String(durationMs) } : {}),
            ...(outcome === "interrupted" ? { interrupt_reason: "user" } : {}),
            ...(err?.errorType ? { error_type: err.errorType } : {}),
          },
          payload: err
            ? {
                error_message: err.errorMessage,
                error_truncated: err.errorTruncated,
                ...(err.errorStatus !== undefined ? { error_status: err.errorStatus } : {}),
              }
            : {},
        });

        currentTurnId = null;
        turnStartMs = null;
        turnExecStartedEmitted = false;
        if (!boundaryBlocked) {
          for (const id of walkedIds) seen.delete(id);
          walkedIds = [];
          settled = { messageId: msg.id, atMs: msgCreatedMs };
        }
        break;
      }

      default:
        break;
    }
  }

  let openTurn = currentTurnId !== null;
  if (currentTurnId !== null && turnExecStartedEmitted) {
    const eventId = closedEventId(currentTurnId);
    if (options.closeOpenTurn) {
      emit({
        eventId,
        eventType: "agent.execution.completed",
        timeMs: nowMs,
        turnId: currentTurnId,
        opencodeMessageId: currentTurnId,
        fields: {
          status: "interrupted",
          interrupt_reason: options.closeOpenTurn,
          ...(turnStartMs !== null ? { duration_ms: String(Math.max(0, nowMs - turnStartMs)) } : {}),
        },
        payload: {},
      });
    }
    openTurn = !seen.has(eventId);
  }

  state.emittedEventIds = [...seen];
  if (settled) state.settled = settled;
  return { events: out, openTurn, childSessionIds: [...childSessionIds] };
}

export type TelemetryMode = "off" | "local" | "cls";
export type TelemetryEnv = "daily" | "prod";

export type TelemetryEventType =
  | "agent.prompt.submitted"
  | "agent.tool.called"
  | "agent.tool.completed"
  | "agent.step.started"
  | "agent.step.completed"
  | "agent.execution.started"
  | "agent.execution.completed"
  | "agent.retry.scheduled"
  | "agent.compaction.ended"
  | "agent.skill.activated"
  | "agent.shell.ended"
  | "ui.button.clicked";

export interface TelemetryBatcher {
  enqueue(events: TelemetryEvent[]): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Normalized telemetry event written to local daily JSONL and/or Tencent Cloud CLS.
 * All keys in `fields` are emitted as top-level CLS Content keys and MUST NOT start with `_`.
 */
export interface TelemetryEvent {
  eventId: string;
  schemaVersion: "1";
  eventType: TelemetryEventType;
  timeMs: number;
  occurredAt: string;
  env: TelemetryEnv;
  userId: string;
  workspaceId: string;
  productSessionId: string;
  opencodeSessionId: string;
  sandboxId: string;
  runtimePin: string;
  turnId: string | null;
  opencodeSeq: number;
  opencodeEventId: string;
  fields: Record<string, string>;
  payload: Record<string, unknown>;
}

/** One projected message returned by OpenCode 2.1.4 `GET /api/session/:id/message`. */
export interface OpenCodeProjectedMessage {
  id: string;
  type: string;
  time?: {
    created?: number | string;
    streamed?: number | string;
    completed?: number | string;
  };
  [key: string]: unknown;
}

export interface TurnCorrelatorState {
  /** Deterministic eventIds already emitted for this opencodeSessionId (capped at 5000). */
  emittedEventIds: string[];
  /** Monotonic per-session sequence counter assigned to emitted telemetry events. */
  nextSeq: number;
}

export interface SessionTelemetryContext {
  env: TelemetryEnv;
  userId: string;
  workspaceId: string;
  productSessionId: string;
  opencodeSessionId: string;
  sandboxId: string;
  runtimePin: string;
}

export interface TelemetryCursorRecord {
  productSessionId: string;
  opencodeSessionId: string;
  workspaceId: string;
  ownerUserId: string;
  sandboxId: string;
  lastSeq: number;
  state: TurnCorrelatorState;
  lastSyncedAt: string;
}

export interface TelemetryCursorStore {
  get(productSessionId: string, opencodeSessionId: string): Promise<TelemetryCursorRecord | null>;
  upsert(record: TelemetryCursorRecord): Promise<void>;
  withSessionLock<T>(
    productSessionId: string,
    fn: () => Promise<T>,
  ): Promise<{ ran: true; value: T } | { ran: false }>;
}

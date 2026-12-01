/**
 * Wire shapes of OpenCode 2.1.4 that the bridge relies on.
 * Every event on the wire is an envelope; type-specific fields live in `data`.
 */
export interface OpenCodeEvent<T extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  created: number;
  type: string;
  /** Present on durable events only. Ephemeral events (stream deltas) are live-only. */
  durable?: {
    aggregateID: string;
    seq: number;
    version: number;
  };
  location?: { directory: string };
  metadata?: Record<string, unknown>;
  data: T;
}

/** Emitted once when a session log read reaches its captured watermark. */
export interface LogSynced {
  type: "log.synced";
  aggregateID: string;
  seq?: number;
}

export type SessionEventData = Record<string, unknown> & { sessionID?: string };

/** `Model.Ref` is an object on the wire, not "provider/model". */
export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface SessionInfo {
  id: string;
  projectID: string;
  directory: string;
  agent?: string;
  model?: ModelRef;
  time?: { created?: number; updated?: number };
  [key: string]: unknown;
}

export interface ImportUserMessage {
  id: string;
  type: "user";
  text: string;
  time: { created: number };
}

export interface ImportAssistantMessage {
  id: string;
  type: "assistant";
  agent: string;
  model: ModelRef;
  content: Array<{ type: "text"; text: string }>;
  time: { created: number };
}

export interface SessionImportPayload {
  info: {
    id: string;
    projectID: string;
    agent: string;
    model: ModelRef;
    cost: number;
    tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
    time: { created: number; updated: number };
    location: { directory: string };
  };
  messages: Array<ImportUserMessage | ImportAssistantMessage>;
}

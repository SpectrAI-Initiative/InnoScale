import type { UIMessage } from "ai";
import { nanoid } from "nanoid";
import type { OpenCodeClient } from "../opencode/client";
import type { ModelRef } from "../opencode/types";
import {
  findRuntimeSession,
  insertRuntimeSession,
  updateRuntimeSession,
  type RuntimeSessionKey,
  type RuntimeSessionRow,
} from "../runtime-sessions";
import { countAssistantTurns } from "./new-input";
import { newRuntimeSessionId, toImportMessages } from "./legacy-import";

const RUNTIME_AGENT = "build";

/**
 * Session-level permission rules. v1 has no approval UI, so everything inside
 * the runtime is allowed and the `question` tool (which blocks until a user
 * answers) is denied.
 */
export const RUNTIME_PERMISSIONS = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "question", resource: "*", effect: "deny" },
];

const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

export interface EnsureSessionInput {
  client: OpenCodeClient;
  key: RuntimeSessionKey;
  directory: string;
  model: ModelRef;
  /** Everything the UI shows before the new user input. */
  history: UIMessage[];
  runtimeId: string;
  runtimePin: string;
  /**
   * Skip the divergence rebuild. Used when the runtime is one turn ahead of
   * the visible history and still running: the UI dropped a failed stream and
   * retried, so the bridge attaches to the running turn instead of rebuilding.
   */
  tolerateTurnMismatch?: boolean;
}

function newSession(client: OpenCodeClient, directory: string, model: ModelRef) {
  return client.createSession(directory, { agent: RUNTIME_AGENT, model, permissions: RUNTIME_PERMISSIONS });
}

/**
 * Makes sure a runtime session exists that matches what the user sees.
 *
 * The UI history is the source of truth. When its completed-turn count no
 * longer matches the runtime session (first contact with a session created
 * before the switch, a regenerated answer, client-side compaction, or a
 * runtime that lost its data) the session is rebuilt by importing the text
 * history, so the next prompt continues from the visible conversation.
 */
export async function ensureRuntimeSession(input: EnsureSessionInput): Promise<RuntimeSessionRow> {
  const { client, key, directory, model } = input;
  const expectedTurns = countAssistantTurns(input.history);

  let mapping = await findRuntimeSession(key);
  if (!mapping) {
    const session = await newSession(client, directory, model);
    mapping = await insertRuntimeSession({
      productSessionKey: key.productSessionKey,
      workspaceId: key.workspaceId,
      ownerUserId: key.ownerUserId,
      runtime: "opencode",
      opencodeSessionId: session.id,
      runtimeId: input.runtimeId,
      runtimePin: input.runtimePin,
    });
  }

  if (mapping.turnCount === expectedTurns || input.tolerateTurnMismatch) {
    try {
      await client.switchModel(mapping.opencodeSessionId, directory, model);
      return mapping;
    } catch (error) {
      // The runtime forgot the session (data volume wiped): fall through and rebuild.
      if (!(error instanceof Error) || (error as { status?: unknown }).status !== 404) throw error;
    }
  }

  const session = await rebuildSession(input);
  await updateRuntimeSession(mapping.id, {
    opencodeSessionId: session.id,
    turnCount: expectedTurns,
    lastEventSeq: "0",
    state: "ready",
  });
  return { ...mapping, opencodeSessionId: session.id, turnCount: expectedTurns, lastEventSeq: "0", state: "ready" };
}

async function rebuildSession(input: EnsureSessionInput): Promise<{ id: string }> {
  const { client, directory, model } = input;
  const messages = toImportMessages(input.history, model);
  if (messages.length === 0) return newSession(client, directory, model);

  // `projectID` is required by import and belongs to the location; a throwaway
  // session at the same directory is the reliable way to read it.
  const probe = await newSession(client, directory, model);
  await client.deleteSession(probe.id, directory).catch(() => undefined);

  const now = Date.now();
  return client.importSession(
    {
      info: {
        id: newRuntimeSessionId(),
        projectID: probe.projectID,
        agent: RUNTIME_AGENT,
        model,
        cost: 0,
        tokens: ZERO_TOKENS,
        time: { created: now, updated: now },
        location: { directory },
      },
      messages,
    },
    directory,
  );
}

/** Serializes work per product session so two tabs cannot race a prompt. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export function newMessageId(): string {
  return `oc-${nanoid()}`;
}

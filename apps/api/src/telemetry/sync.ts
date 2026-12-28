import type { RuntimeSessionStore } from "../runtime-sessions";
import type { ClsUploader } from "./cls-client";
import { correlateMessages, createEmptyCorrelatorState } from "./correlator";
import type { LocalTelemetryLog } from "./local-log";
import { readSessionMessages } from "./message-reader";
import type { SessionTelemetryContext, TelemetryCursorStore, TelemetryEnv, TelemetryEvent } from "./types";

export interface SyncSessionTelemetryLogger {
  warn(message: string, detail?: Record<string, unknown>): void;
}

export interface SyncSessionTelemetryInput {
  record: {
    id: string;
    sessionId: string;
    endpoint: string | null;
    providerRef?: string | null;
    runtimePin?: string | null;
  };
  env: TelemetryEnv;
  sessions: Pick<RuntimeSessionStore, "findByProductSessionId">;
  cursorStore: TelemetryCursorStore;
  localLog?: LocalTelemetryLog;
  clsUploader?: ClsUploader;
  password?: string;
  extraHeaders?: Record<string, string>;
  log?: SyncSessionTelemetryLogger;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  budgetMs?: number;
  /** Set when the sandbox is about to be destroyed; see `CorrelateOptions.closeOpenTurn`. */
  closeOpenTurn?: string;
  maxPagesPerSession?: number;
  pageLimit?: number;
}

/**
 * Exports incremental P0 + P1 telemetry from OpenCode's projected messages
 * (`GET /api/session/:id/message`) on `onIdle` / `onBeforeRelease`, writes
 * best-effort local daily JSONL logs, and uploads to Tencent Cloud CLS when
 * configured. Subagent sessions are followed from the calls that started them.
 * Never throws so sandbox reclaim is never blocked.
 */
export async function syncSessionTelemetry(input: SyncSessionTelemetryInput): Promise<void> {
  try {
    const endpoint = input.record.endpoint?.trim();
    if (!endpoint) return;

    const binding = await input.sessions.findByProductSessionId(input.record.sessionId);
    if (!binding || binding.opencodeSessionIds.length === 0) return;

    const now = input.now ?? (() => new Date());
    const budgetMs = input.budgetMs ?? 15_000;
    const deadline = now().getTime() + budgetMs;

    const lockResult = await input.cursorStore.withSessionLock(binding.productSessionId, async () => {
      const visited = new Set<string>();

      const upload = async (events: TelemetryEvent[], opencodeSessionId: string): Promise<boolean> => {
        const detail = {
          productSessionId: binding.productSessionId,
          opencodeSessionId,
          eventCount: events.length,
        };
        if (input.localLog) {
          try {
            await input.localLog.append(events);
          } catch (error) {
            input.log?.warn("failed to write local telemetry log", {
              ...detail,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (input.clsUploader) {
          try {
            await input.clsUploader.uploadEvents(events);
          } catch (error) {
            input.log?.warn("CLS upload failed; skipping cursor advance", {
              ...detail,
              error: error instanceof Error ? error.message : String(error),
            });
            return false;
          }
        }
        return true;
      };

      /** Returns whether the session and its subagents are completely exported. */
      const syncOne = async (opencodeSessionId: string, parentId?: string): Promise<boolean> => {
        visited.add(opencodeSessionId);
        const remainingMs = deadline - now().getTime();
        if (remainingMs <= 0) {
          input.log?.warn("telemetry sync budget exhausted", {
            productSessionId: binding.productSessionId,
            opencodeSessionId,
          });
          return false;
        }

        const existing = await input.cursorStore.get(binding.productSessionId, opencodeSessionId);
        const state = existing ? existing.state : createEmptyCorrelatorState();

        let msgResult;
        try {
          msgResult = await readSessionMessages({
            baseUrl: endpoint,
            opencodeSessionId,
            directory: binding.directory,
            password: input.password,
            extraHeaders: input.extraHeaders,
            fetchImpl: input.fetchImpl,
            now,
            budgetMs: remainingMs,
            maxPages: input.maxPagesPerSession,
            pageLimit: input.pageLimit,
          });
        } catch (error) {
          input.log?.warn("failed to fetch opencode session messages for telemetry", {
            productSessionId: binding.productSessionId,
            opencodeSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }

        const ctx: SessionTelemetryContext = {
          env: input.env,
          userId: binding.ownerUserId,
          workspaceId: binding.workspaceId,
          productSessionId: binding.productSessionId,
          opencodeSessionId,
          sandboxId: input.record.id,
          runtimePin: input.record.runtimePin ?? binding.runtimePin,
          ...(parentId ? { parentOpencodeSessionId: parentId } : {}),
        };

        const { events, openTurn, childSessionIds } = correlateMessages(
          ctx,
          state,
          msgResult.messages,
          now().getTime(),
          { closeOpenTurn: input.closeOpenTurn },
        );
        const children = [...new Set([...(state.pendingChildSessionIds ?? []), ...childSessionIds])];
        if (events.length === 0 && children.length === 0) return !openTurn;
        if (events.length > 0 && !(await upload(events, opencodeSessionId))) return false;

        const save = (pending: string[]) => {
          state.pendingChildSessionIds = pending.length > 0 ? pending : undefined;
          return input.cursorStore.upsert({
            productSessionId: binding.productSessionId,
            opencodeSessionId,
            workspaceId: binding.workspaceId,
            ownerUserId: binding.ownerUserId,
            sandboxId: input.record.id,
            lastSeq: state.nextSeq,
            state,
            lastSyncedAt: now().toISOString(),
          });
        };
        // Saved before the subagents are read: their messages may no longer be
        // referenced next time, so an interrupted pass must leave them pending.
        await save(children);
        if (children.length === 0) return !openTurn;

        const pending: string[] = [];
        for (const childId of children) {
          if (visited.has(childId)) continue;
          if (!(await syncOne(childId, opencodeSessionId))) pending.push(childId);
        }
        if (pending.length !== children.length) await save(pending);
        return !openTurn && pending.length === 0;
      };

      for (const opencodeSessionId of binding.opencodeSessionIds) {
        if (!visited.has(opencodeSessionId)) await syncOne(opencodeSessionId);
      }
    });

    if (!lockResult.ran) {
      input.log?.warn("skipped telemetry sync because another instance holds the session lock", {
        productSessionId: binding.productSessionId,
      });
    }
  } catch (error) {
    input.log?.warn("telemetry sync failed unexpectedly", {
      productSessionId: input.record.sessionId,
      sandboxId: input.record.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

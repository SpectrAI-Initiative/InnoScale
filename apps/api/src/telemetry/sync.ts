import type { RuntimeSessionStore } from "../runtime-sessions";
import type { ClsUploader } from "./cls-client";
import { createEmptyCorrelatorState, extractTelemetryFromMessages } from "./correlator";
import type { LocalTelemetryLog } from "./local-log";
import { readSessionMessages } from "./message-reader";
import type { SessionTelemetryContext, TelemetryCursorStore, TelemetryEnv } from "./types";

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
  maxPagesPerSession?: number;
  pageLimit?: number;
}

/**
 * Exports incremental P0 + P1 telemetry from OpenCode's projected messages
 * (`GET /api/session/:id/message`) on `onIdle` / `onBeforeRelease`, writes
 * best-effort local daily JSONL logs, and uploads to Tencent Cloud CLS when
 * configured. Never throws so sandbox reclaim is never blocked.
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
      for (const opencodeSessionId of binding.opencodeSessionIds) {
        const remainingMs = deadline - now().getTime();
        if (remainingMs <= 0) {
          input.log?.warn("telemetry sync budget exhausted", {
            productSessionId: binding.productSessionId,
            opencodeSessionId,
          });
          break;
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
          continue;
        }

        const ctx: SessionTelemetryContext = {
          env: input.env,
          userId: binding.ownerUserId,
          workspaceId: binding.workspaceId,
          productSessionId: binding.productSessionId,
          opencodeSessionId,
          sandboxId: input.record.id,
          runtimePin: input.record.runtimePin ?? binding.runtimePin,
        };

        const events = extractTelemetryFromMessages(ctx, state, msgResult.messages, now().getTime());
        if (events.length === 0) continue;

        if (input.localLog) {
          try {
            await input.localLog.append(events);
          } catch (error) {
            input.log?.warn("failed to write local telemetry log", {
              productSessionId: binding.productSessionId,
              opencodeSessionId,
              eventCount: events.length,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (input.clsUploader) {
          try {
            await input.clsUploader.uploadEvents(events);
          } catch (error) {
            input.log?.warn("CLS upload failed; skipping cursor advance", {
              productSessionId: binding.productSessionId,
              opencodeSessionId,
              eventCount: events.length,
              error: error instanceof Error ? error.message : String(error),
            });
            continue;
          }
        }

        await input.cursorStore.upsert({
          productSessionId: binding.productSessionId,
          opencodeSessionId,
          workspaceId: binding.workspaceId,
          ownerUserId: binding.ownerUserId,
          sandboxId: input.record.id,
          lastSeq: state.nextSeq,
          state,
          lastSyncedAt: now().toISOString(),
        });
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

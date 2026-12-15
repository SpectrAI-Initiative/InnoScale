import type { ClsUploader } from "./cls-client";
import type { LocalTelemetryLog } from "./local-log";
import type { SyncSessionTelemetryLogger } from "./sync";
import type { TelemetryBatcher, TelemetryEvent } from "./types";

export interface TelemetryBatcherOptions {
  localLog?: LocalTelemetryLog;
  clsUploader?: ClsUploader;
  log?: SyncSessionTelemetryLogger;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  maxBufferSize?: number;
  now?: () => number;
}

const DEFAULT_FLUSH_INTERVAL_MS = 3_000;
const DEFAULT_MAX_BATCH_SIZE = 100;
const DEFAULT_MAX_BUFFER_SIZE = 2_000;
const OVERFLOW_WARN_INTERVAL_MS = 30_000;

/**
 * In-memory non-blocking batcher for ingested web UI telemetry events.
 * Buffers events up to `maxBatchSize` / `flushIntervalMs` and forwards them
 * to `localLog` and `clsUploader` in isolated try/catch blocks.
 */
export function createTelemetryBatcher(options: TelemetryBatcherOptions): TelemetryBatcher {
  const flushIntervalMs = Math.max(10, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
  const maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
  const maxBufferSize = Math.max(maxBatchSize, options.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE);
  const now = options.now ?? (() => Date.now());

  const buffer: TelemetryEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let flushChain: Promise<void> = Promise.resolve();
  let lastOverflowWarnAt = 0;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const armTimer = () => {
    if (closed || timer !== null || buffer.length === 0) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, flushIntervalMs);
    timer.unref?.();
  };

  const writeBatch = async (batch: TelemetryEvent[]): Promise<void> => {
    if (batch.length === 0) return;
    if (options.localLog) {
      try {
        await options.localLog.append(batch);
      } catch (error) {
        options.log?.warn("failed to write local ui telemetry log", {
          eventCount: batch.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (options.clsUploader) {
      try {
        await options.clsUploader.uploadEvents(batch);
      } catch (error) {
        options.log?.warn("CLS upload failed for ui telemetry batch", {
          eventCount: batch.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  const runFlush = async (): Promise<void> => {
    clearTimer();
    while (buffer.length > 0) {
      const batch = buffer.splice(0, maxBatchSize);
      await writeBatch(batch);
    }
  };

  const flush = (): Promise<void> => {
    const next = flushChain.then(runFlush, runFlush);
    flushChain = next;
    return next;
  };

  return {
    enqueue(events: TelemetryEvent[]): void {
      if (closed || events.length === 0) return;
      for (const event of events) {
        if (buffer.length >= maxBufferSize) {
          buffer.shift();
          const t = now();
          if (t - lastOverflowWarnAt >= OVERFLOW_WARN_INTERVAL_MS) {
            lastOverflowWarnAt = t;
            options.log?.warn("ui telemetry buffer full; dropping oldest event", {
              maxBufferSize,
            });
          }
        }
        buffer.push(event);
      }
      if (buffer.length >= maxBatchSize) {
        void flush();
      } else {
        armTimer();
      }
    },
    flush,
    async close(): Promise<void> {
      closed = true;
      clearTimer();
      await flush();
    },
  };
}

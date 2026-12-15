import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetryBatcher } from "./batcher";
import type { TelemetryEvent } from "./types";

function makeUiEvent(seq: number): TelemetryEvent {
  return {
    eventId: `ui_${seq}`,
    schemaVersion: "1",
    eventType: "ui.button.clicked",
    timeMs: 1_797_000_000_000 + seq,
    occurredAt: new Date(1_797_000_000_000 + seq).toISOString(),
    env: "daily",
    userId: "user_1",
    workspaceId: "ws_1",
    productSessionId: "sess_1",
    opencodeSessionId: "",
    sandboxId: "",
    runtimePin: "",
    turnId: null,
    opencodeSeq: 0,
    opencodeEventId: "",
    fields: {
      event_source: "web_ui",
      client_session_id: "tab_1",
      ui_seq: String(seq),
      action_id: "session.agent.create",
      target_entity: "agent_session",
      target_action: "create",
      ui_zone: "rail",
    },
    payload: { client_time_ms: 1_797_000_000_000 + seq, received_at_ms: 1_797_000_000_000 + seq },
  };
}

describe("createTelemetryBatcher", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes immediately when buffer reaches maxBatchSize", async () => {
    const localBatches: TelemetryEvent[][] = [];
    const clsBatches: TelemetryEvent[][] = [];
    const batcher = createTelemetryBatcher({
      maxBatchSize: 3,
      flushIntervalMs: 60_000,
      localLog: {
        async append(events) {
          localBatches.push(events);
        },
      },
      clsUploader: {
        async uploadEvents(events) {
          clsBatches.push(events);
        },
      },
    });

    batcher.enqueue([makeUiEvent(1), makeUiEvent(2)]);
    expect(localBatches).toHaveLength(0);

    batcher.enqueue([makeUiEvent(3), makeUiEvent(4)]);
    await batcher.flush();

    expect(localBatches.flat().map((e) => e.eventId)).toEqual(["ui_1", "ui_2", "ui_3", "ui_4"]);
    expect(clsBatches.flat().map((e) => e.eventId)).toEqual(["ui_1", "ui_2", "ui_3", "ui_4"]);
    await batcher.close();
  });

  it("flushes periodically on flushIntervalMs and drains remaining events on close", async () => {
    vi.useFakeTimers();
    const uploaded: string[] = [];
    const batcher = createTelemetryBatcher({
      maxBatchSize: 10,
      flushIntervalMs: 1_000,
      clsUploader: {
        async uploadEvents(events) {
          uploaded.push(...events.map((e) => e.eventId));
        },
      },
    });

    batcher.enqueue([makeUiEvent(1)]);
    expect(uploaded).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(uploaded).toEqual(["ui_1"]);

    batcher.enqueue([makeUiEvent(2)]);
    await batcher.close();
    expect(uploaded).toEqual(["ui_1", "ui_2"]);
  });

  it("drops oldest events when exceeding maxBufferSize and logs a throttled warning", async () => {
    const warnings: string[] = [];
    const localIds: string[] = [];
    const batcher = createTelemetryBatcher({
      maxBatchSize: 3,
      maxBufferSize: 3,
      flushIntervalMs: 60_000,
      log: {
        warn(msg) {
          warnings.push(msg);
        },
      },
      localLog: {
        async append(events) {
          localIds.push(...events.map((e) => e.eventId));
        },
      },
    });

    // maxBatchSize === maxBufferSize === 3, enqueue 2 then 2 more:
    // before the 4th push hits buffer size, 3rd push hits maxBatchSize, wait — use enqueue of 4 in one call:
    // buffer grows 1,2,3 then 4th drops oldest (1) leaving 2,3,4 before batch flush runs.
    batcher.enqueue([makeUiEvent(1), makeUiEvent(2), makeUiEvent(3), makeUiEvent(4)]);
    await batcher.flush();

    expect(localIds).toEqual(["ui_2", "ui_3", "ui_4"]);
    expect(warnings.length).toBe(1);
    await batcher.close();
  });

  it("isolates localLog and clsUploader failures without throwing", async () => {
    const warnings: string[] = [];
    const localIds: string[] = [];
    const batcher = createTelemetryBatcher({
      maxBatchSize: 10,
      flushIntervalMs: 60_000,
      log: {
        warn(msg) {
          warnings.push(msg);
        },
      },
      localLog: {
        async append(events) {
          localIds.push(...events.map((e) => e.eventId));
        },
      },
      clsUploader: {
        async uploadEvents() {
          throw new Error("CLS timeout");
        },
      },
    });

    batcher.enqueue([makeUiEvent(1)]);
    await expect(batcher.flush()).resolves.toBeUndefined();
    expect(localIds).toEqual(["ui_1"]);
    expect(warnings).toContain("CLS upload failed for ui telemetry batch");
    await batcher.close();
  });
});

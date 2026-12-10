import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalTelemetryLog } from "./local-log";
import type { TelemetryEvent } from "./types";

function makeEvent(id: string, textSize = 16): TelemetryEvent {
  return {
    eventId: id,
    schemaVersion: "1",
    eventType: "agent.prompt.submitted",
    timeMs: 1_700_000_000_000,
    occurredAt: "2023-11-14T22:13:20.000Z",
    env: "daily",
    userId: "user_1",
    workspaceId: "ws_1",
    productSessionId: "prod_1",
    opencodeSessionId: "oc_1",
    sandboxId: "sbx_1",
    runtimePin: "2.1.4",
    turnId: "turn_1",
    opencodeSeq: 1,
    opencodeEventId: "evt_1",
    fields: { prompt_bytes: String(textSize) },
    payload: { prompt_text: "a".repeat(textSize) },
  };
}

describe("createLocalTelemetryLog", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("appends events as NDJSON to events-YYYY-MM-DD.jsonl", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "innoscale-tel-"));
    dirs.push(dir);
    const log = createLocalTelemetryLog({
      logDir: dir,
      now: () => new Date("2026-12-10T10:00:00.000Z"),
    });

    await log.append([makeEvent("e1"), makeEvent("e2")]);

    const content = await readFile(path.join(dir, "events-2026-12-10.jsonl"), "utf8");
    const lines = content.trim().split("\n").map((line) => JSON.parse(line) as TelemetryEvent);
    expect(lines.map((l) => l.eventId)).toEqual(["e1", "e2"]);
  });

  it("prunes oldest daily files when exceeding maxMb", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "innoscale-tel-"));
    dirs.push(dir);
    // Pre-seed two older files of 600KB each (~1.2MB total > 1MB limit)
    await writeFile(path.join(dir, "events-2026-12-08.jsonl"), "x".repeat(600 * 1024));
    await writeFile(path.join(dir, "events-2026-12-09.jsonl"), "y".repeat(600 * 1024));

    const log = createLocalTelemetryLog({
      logDir: dir,
      maxMb: 1,
      now: () => new Date("2026-12-10T10:00:00.000Z"),
    });

    await log.append([makeEvent("e3", 1024)]);

    const remaining = (await readdir(dir)).sort();
    expect(remaining).toEqual(["events-2026-12-09.jsonl", "events-2026-12-10.jsonl"]);
  });
});

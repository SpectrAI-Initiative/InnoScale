import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord } from "@/lib/storage/agent-history";
import { startFakeOpenCode, type FakeOpenCode } from "../testing/fake-opencode";
import { createRuntimeRestoreStore, formatCosHistoryForContext, injectL1ContextToSession } from "./l1-context";

const PASSWORD = "l1-context-password";

type HistoryRecordInput = Pick<AgentSessionRecord, "session" | "messages" | "opencode">;

function makeRecord(overrides: {
  messages?: unknown[];
  opencodeMessages?: unknown[];
} = {}): HistoryRecordInput {
  return {
    session: {
      id: "ses_cos_1",
      name: "Test Session",
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
      messageCount: (overrides.messages ?? []).length,
    },
    messages: (overrides.messages ?? []) as AgentSessionRecord["messages"],
    ...(overrides.opencodeMessages !== undefined
      ? {
          opencode: {
            version: 1 as const,
            format: "opencode" as const,
            syncedAt: "2026-12-24T00:05:00.000Z",
            messages: overrides.opencodeMessages,
          },
        }
      : {}),
  };
}

describe("formatCosHistoryForContext", () => {
  it("returns null for an empty or brand-new session", () => {
    expect(formatCosHistoryForContext(makeRecord())).toBeNull();
    expect(
      formatCosHistoryForContext(
        makeRecord({
          messages: [{ id: "m1", role: "system", parts: [] }],
          opencodeMessages: [],
        }),
      ),
    ).toBeNull();
  });

  it("prefers opencode.messages over legacy messages and summarizes tool steps cleanly", () => {
    const formatted = formatCosHistoryForContext(
      makeRecord({
        messages: [{ id: "legacy-1", role: "user", parts: [{ type: "text", text: "legacy text should not win" }] }],
        opencodeMessages: [
          {
            info: { role: "user" },
            parts: [{ type: "text", text: "Remember secret codename AURORA-7391." }],
          },
          {
            info: { role: "assistant" },
            parts: [
              { type: "reasoning", text: "internal scratchpad omitted" },
              { type: "tool", state: { tool: "bash", status: "completed", input: { command: "echo hi" }, content: [{ text: "huge raw output" }] } },
              { type: "text", text: "Understood, I noted AURORA-7391." },
            ],
          },
        ],
      }),
    );

    expect(formatted).not.toBeNull();
    expect(formatted).toContain("User: Remember secret codename AURORA-7391.");
    expect(formatted).toContain("Assistant: [Tool: bash (echo hi)]\nUnderstood, I noted AURORA-7391.");
    expect(formatted).not.toContain("internal scratchpad omitted");
    expect(formatted).not.toContain("legacy text should not win");
  });

  it("falls back to legacy messages when opencode.messages is empty and truncates oldest turns when preserveHeadTurns=0", () => {
    const turns = Array.from({ length: 12 }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      text: `turn-${idx + 1} ${"x".repeat(80)}`,
    }));

    const formatted = formatCosHistoryForContext(
      makeRecord({ messages: turns }),
      { maxTurns: 6, maxChars: 650, maxTurnChars: 120, preserveHeadTurns: 0 },
    );

    expect(formatted).not.toBeNull();
    expect(formatted).toContain("[... Earlier conversation turns omitted ...]");
    expect(formatted).toContain("turn-12");
    expect(formatted).not.toContain("User: turn-1 ");
    expect(formatted!.length).toBeLessThanOrEqual(650);
  });

  it("bounds 40 rounds with oversized tool output while retaining experiment constraints", () => {
    const opencodeMessages = Array.from({ length: 40 }, (_, i) => [
      { info: { role: "user" }, parts: [{ type: "text", text: i === 0 ? "OMEGA-204: keep pH at 7" : "repeat " + i }] },
      { info: { role: "assistant" }, parts: [
        { type: "tool", tool: "bash", state: { input: { command: "cat data.csv" }, output: "huge".repeat(25000) } },
        { type: "text", text: "result " + i + " " + "x".repeat(3500) },
      ] },
    ]).flat();
    const formatted = formatCosHistoryForContext(makeRecord({ opencodeMessages }))!;
    expect(formatted.length).toBeLessThanOrEqual(24000);
    expect(formatted).toContain("OMEGA-204: keep pH at 7");
    expect(formatted).toContain("result 39");
    expect(formatted).not.toContain("huge");
  });

  it("preserves both Round 1 anchor and latest turns across 12+ round conversations without exceeding maxChars", () => {
    const opencodeMessages: unknown[] = [];
    for (let round = 1; round <= 12; round += 1) {
      opencodeMessages.push({
        info: { role: "user" },
        parts: [{ type: "text", text: round === 1 ? "Remember research code OMEGA-204." : `Follow-up question round ${round} ${"y".repeat(250)}` }],
      });
      opencodeMessages.push({
        info: { role: "assistant" },
        parts: [{ type: "text", text: round === 1 ? "Recorded OMEGA-204." : `Detailed answer for round ${round} ${"z".repeat(250)}` }],
      });
    }

    const formatted = formatCosHistoryForContext(
      makeRecord({ opencodeMessages }),
      { maxTurns: 12, maxChars: 2400, maxTurnChars: 400 },
    );

    expect(formatted).not.toBeNull();
    expect(formatted).toContain("OMEGA-204");
    expect(formatted).toContain("Detailed answer for round 12");
    expect(formatted).toContain("[... Earlier conversation turns omitted ...]");
    expect(formatted!.length).toBeLessThanOrEqual(2400);
  });
});

describe("injectL1ContextToSession", () => {
  let fake: FakeOpenCode;

  beforeAll(async () => {
    fake = await startFakeOpenCode({ password: PASSWORD });
  });

  afterAll(async () => {
    await fake.close();
  });

  beforeEach(() => {
    fake.reset({ sessions: [{ id: "oc_rebuilt_1", directory: "/workspace" }], nextIds: [] });
    fake.requests.length = 0;
  });

  it("skips upstream PUT when history has no turns", async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const bridged = await injectL1ContextToSession({
      runtime: { baseUrl: fake.url, password: PASSWORD, sandboxId: "sbx_1", pin: "2.4.3", forceDeny: [] },
      directory: "/workspace",
      opencodeSessionId: "oc_rebuilt_1",
      record: makeRecord(),
      log,
    });

    expect(bridged).toBe(false);
    expect(fake.requests).toHaveLength(0);
  });

  it("writes formatted L1 transcript to OpenCode experimental instructions entry", async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const bridged = await injectL1ContextToSession({
      runtime: { baseUrl: fake.url, password: PASSWORD, sandboxId: "sbx_1", pin: "2.4.3", forceDeny: [] },
      directory: "/workspace",
      opencodeSessionId: "oc_rebuilt_1",
      record: makeRecord({
        opencodeMessages: [
          { role: "user", parts: [{ type: "text", text: "My key is ZETA-42." }] },
          { role: "assistant", parts: [{ type: "text", text: "Saved ZETA-42." }] },
        ],
      }),
      log,
    });

    expect(bridged).toBe(true);
    expect(fake.instructions.get("oc_rebuilt_1")?.l1_history).toContain("My key is ZETA-42.");
    expect(fake.instructions.get("oc_rebuilt_1")?.l1_history).toContain("Saved ZETA-42.");
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("returns false and logs a warning without throwing when upstream fails", async () => {
    fake.intercept = (req, res) => {
      if (req.path.includes("/instructions/entries/l1_history")) {
        res.writeHead(500);
        res.end("boom");
        return true;
      }
      return false;
    };
    const log = { warn: vi.fn(), error: vi.fn() };

    const bridged = await injectL1ContextToSession({
      runtime: { baseUrl: fake.url, password: PASSWORD, sandboxId: "sbx_1", pin: "2.4.3", forceDeny: [] },
      directory: "/workspace",
      opencodeSessionId: "oc_rebuilt_1",
      record: makeRecord({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }] }),
      log,
    });

    expect(bridged).toBe(false);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("expires restore notes cleanly by TTL and opencodeSessionId match", () => {
    const store = createRuntimeRestoreStore(10);
    store.set("ses_1", {
      opencodeSessionId: "oc_a",
      runtimeStatus: "rebuilt",
      contextBridged: true,
      restoreNotes: ["l1_history_bridged"],
      recordedAt: Date.now() - 50,
    });
    expect(store.get("ses_1", "oc_a")).toBeNull();

    store.set("ses_2", {
      opencodeSessionId: "oc_b",
      runtimeStatus: "rebuilt",
      contextBridged: true,
      restoreNotes: ["l1_history_bridged"],
      recordedAt: Date.now(),
    });
    expect(store.get("ses_2", "oc_other")).toBeNull();
    expect(store.get("ses_2", "oc_b")?.contextBridged).toBe(true);
  });
});

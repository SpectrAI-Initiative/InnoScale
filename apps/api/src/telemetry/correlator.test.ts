import { describe, expect, it } from "vitest";
import {
  correlateMessages,
  createEmptyCorrelatorState,
  extractTelemetryFromMessages,
  MAX_ERROR_MESSAGE_BYTES,
  MAX_PROMPT_BYTES,
  MAX_SHELL_COMMAND_BYTES,
  MAX_TOOL_INPUT_BYTES,
  parseCorrelatorState,
  truncateUtf8,
} from "./correlator";
import type { OpenCodeProjectedMessage, SessionTelemetryContext } from "./types";

const CTX: SessionTelemetryContext = {
  env: "daily",
  userId: "user_1",
  workspaceId: "ws_1",
  productSessionId: "prod_ses_1",
  opencodeSessionId: "ses_oc_1",
  sandboxId: "sbx_1",
  runtimePin: "2.1.4",
};

describe("truncateUtf8", () => {
  it("never splits multi-byte UTF-8 characters when truncating", () => {
    const text = "你好世界abc";
    const r = truncateUtf8(text, 7);
    expect(r.truncated).toBe(true);
    expect(r.originalBytes).toBe(15);
    expect(r.text).toBe("你好");
    expect(Buffer.byteLength(r.text, "utf8")).toBeLessThanOrEqual(7);
  });
});

describe("extractTelemetryFromMessages", () => {
  it("extracts full P0 + P1 events for a turn, computes durations, and strips attachment base64", () => {
    const state = createEmptyCorrelatorState();
    const messages: OpenCodeProjectedMessage[] = [
      {
        id: "msg_user_1",
        type: "user",
        text: "Analyze this dataset",
        files: [
          {
            name: "data.csv",
            mime: "text/csv",
            source: { type: "inline" },
            data: Buffer.from("a,b\n1,2\n").toString("base64"),
          },
        ],
        agents: [{ name: "researcher" }],
        skills: [{ id: "sk_1", name: "bio-stats" }],
        time: { created: 1000 },
      },
      {
        id: "msg_asst_1",
        type: "assistant",
        agent: "build",
        model: { providerID: "innoscale", id: "deepseek-v4.1-flash" },
        time: { created: 1030, streamed: 1120, completed: 1700 },
        finish: "stop",
        rawFinish: "stop",
        cost: 0.0042,
        tokens: { input: 1200, output: 300, reasoning: 50, cache: { read: 800, write: 100 } },
        snapshot: { files: ["result.png"] },
        content: [
          {
            type: "tool",
            id: "call_1",
            name: "bash",
            executed: true,
            time: { created: 1100, ran: 1150, completed: 1650 },
            state: {
              status: "completed",
              input: { command: "python analyze.py" },
              content: [{ type: "text", text: "super-large-raw-output-must-not-appear" }],
              metadata: { exitCode: 0, cwd: "/research" },
            },
          },
        ],
      },
      {
        id: "msg_idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 1720 },
      },
    ];

    const out = extractTelemetryFromMessages(CTX, state, messages);
    expect(out.map((e) => e.eventType)).toEqual([
      "agent.prompt.submitted",
      "agent.execution.started",
      "agent.step.started",
      "agent.tool.called",
      "agent.tool.completed",
      "agent.step.completed",
      "agent.execution.completed",
    ]);

    for (const item of out) {
      expect(item.turnId).toBe("msg_user_1");
      expect(Object.keys(item.fields).every((k) => !k.startsWith("_"))).toBe(true);
    }

    const prompt = out[0]!;
    expect(prompt.fields.attachment_count).toBe("1");
    expect(JSON.stringify(prompt.payload)).not.toContain(Buffer.from("a,b\n1,2\n").toString("base64"));
    expect(prompt.payload.attachments).toEqual([
      { name: "data.csv", mime: "text/csv", source_type: "inline", byte_length: 8 },
    ]);

    const called = out[3]!;
    expect(called.fields.tool_name).toBe("bash");
    expect(called.fields.tool_call_id).toBe("call_1");

    const completed = out[4]!;
    expect(completed.fields.tool_name).toBe("bash");
    expect(completed.fields.tool_status).toBe("success");
    expect(completed.fields.duration_ms).toBe("500");
    expect(completed.fields.output_bytes).toBe(String(Buffer.byteLength("super-large-raw-output-must-not-appear")));
    expect(completed.fields.output_items).toBe("1");
    expect(JSON.stringify(completed.payload)).not.toContain("super-large-raw-output-must-not-appear");
    expect(completed.payload.metadata_keys).toEqual(["exitCode", "cwd"]);

    const stepDone = out[5]!;
    expect(stepDone.fields.model_provider).toBe("innoscale");
    expect(stepDone.fields.model_id).toBe("deepseek-v4.1-flash");
    expect(stepDone.fields.cost_usd).toBe("0.0042");
    expect(stepDone.fields.tokens_input).toBe("1200");
    expect(stepDone.fields.tokens_cache_read).toBe("800");
    expect(stepDone.fields.changed_files_count).toBe("1");
    expect(stepDone.fields.duration_ms).toBe("670");

    const execDone = out[6]!;
    expect(execDone.fields.status).toBe("succeeded");
    expect(execDone.fields.duration_ms).toBe("720");
  });

  it("deduplicates mid-turn syncs and emits only newly completed tool/step/idle events later", () => {
    const state = createEmptyCorrelatorState();

    // Sync 1 while tool is running
    const first = extractTelemetryFromMessages(CTX, state, [
      { id: "u1", type: "user", text: "hi", time: { created: 1000 } },
      {
        id: "a1",
        type: "assistant",
        agent: "build",
        model: { providerID: "p", id: "m" },
        time: { created: 1050 },
        content: [
          {
            type: "tool",
            id: "c1",
            name: "read",
            executed: true,
            time: { created: 1100, ran: 1120 },
            state: { status: "running", input: { path: "a.txt" }, metadata: {} },
          },
        ],
      },
    ]);
    expect(first.map((e) => e.eventType)).toEqual([
      "agent.prompt.submitted",
      "agent.execution.started",
      "agent.step.started",
      "agent.tool.called",
    ]);

    // Sync 2 after tool finishes and turn settles with idle
    const second = extractTelemetryFromMessages(CTX, state, [
      { id: "u1", type: "user", text: "hi", time: { created: 1000 } },
      {
        id: "a1",
        type: "assistant",
        agent: "build",
        model: { providerID: "p", id: "m" },
        time: { created: 1050, completed: 1600 },
        finish: "stop",
        cost: 0.001,
        tokens: { input: 20, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [
          {
            type: "tool",
            id: "c1",
            name: "read",
            executed: true,
            time: { created: 1100, ran: 1120, completed: 1520 },
            state: {
              status: "completed",
              input: { path: "a.txt" },
              content: [{ type: "text", text: "ok" }],
            },
          },
        ],
      },
      { id: "idle_1", type: "idle", outcome: "succeeded", time: { created: 1620 } },
    ]);

    expect(second.map((e) => [e.opencodeSeq, e.eventType, e.turnId])).toEqual([
      [5, "agent.tool.completed", "u1"],
      [6, "agent.step.completed", "u1"],
      [7, "agent.execution.completed", "u1"],
    ]);
    expect(second[0]!.fields.duration_ms).toBe("400");
    expect(second[2]!.fields.duration_ms).toBe("620");
  });

  it("handles tool errors, step failures, retries, compaction, skill, shell, and interrupted idle", () => {
    const state = createEmptyCorrelatorState();
    const out = extractTelemetryFromMessages(CTX, state, [
      {
        id: "a1",
        type: "assistant",
        agent: "build",
        model: { providerID: "p", id: "m" },
        time: { created: 100, completed: 250 },
        finish: "content-filter",
        error: { type: "ContentFilter", message: "blocked" },
        retry: { attempt: 2, at: 190, error: { type: "RateLimit", message: "429", status: 429 } },
        cost: 0.01,
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [
          {
            type: "tool",
            id: "t1",
            name: "read",
            executed: true,
            time: { created: 120, ran: 130, completed: 180 },
            state: {
              status: "error",
              input: { path: "/missing" },
              error: { type: "NotFoundError", message: "no file", status: 404 },
            },
          },
        ],
      },
      {
        id: "cmp_1",
        type: "compaction",
        status: "completed",
        reason: "auto",
        model: { providerID: "p", id: "m" },
        summary: "summary",
        cost: 0.002,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 260 },
      },
      {
        id: "sk_1",
        type: "skill",
        skill: "skill_bio",
        name: "rnaseq",
        text: "skill instructions",
        time: { created: 270 },
      },
      {
        id: "sh_msg_1",
        type: "shell",
        shellID: "sh_1",
        command: "ls -la",
        status: "exited",
        exit: 0,
        output: { output: "file.txt", cursor: 8, size: 8, truncated: false },
        time: { created: 280, completed: 295 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "interrupted",
        time: { created: 320 },
      },
    ]);

    expect(out.map((e) => e.eventType)).toEqual([
      "agent.execution.started",
      "agent.step.started",
      "agent.tool.called",
      "agent.tool.completed",
      "agent.retry.scheduled",
      "agent.step.completed",
      "agent.compaction.ended",
      "agent.skill.activated",
      "agent.shell.ended",
      "agent.execution.completed",
    ]);

    expect(out[0]!.turnId).toBe("turn_a1");
    expect(out[3]!.fields.tool_status).toBe("failed");
    expect(out[3]!.fields.error_type).toBe("NotFoundError");
    expect(out[4]!.fields.retry_attempt).toBe("2");
    expect(out[5]!.fields.status).toBe("failed");
    expect(out[5]!.fields.finish_reason).toBe("content-filter");
    expect(out[6]!.fields.compaction_reason).toBe("auto");
    expect(out[7]!.fields.skill_id).toBe("skill_bio");
    expect(out[8]!.fields.duration_ms).toBe("15");
    expect(out[9]!.fields.status).toBe("interrupted");
    expect(out[9]!.fields.interrupt_reason).toBe("user");
    expect(out[9]!.fields.duration_ms).toBe("220");
  });

  it("enforces payload byte limits on prompt, tool input, error message, and shell command", () => {
    const state = createEmptyCorrelatorState();
    const big = "x".repeat(32 * 1024);
    const out = extractTelemetryFromMessages(CTX, state, [
      { id: "u1", type: "user", text: big, time: { created: 100 } },
      {
        id: "a1",
        type: "assistant",
        agent: "build",
        model: { providerID: "p", id: "m" },
        time: { created: 110 },
        content: [
          {
            type: "tool",
            id: "t1",
            name: "bash",
            executed: true,
            time: { created: 115, ran: 115, completed: 120 },
            state: {
              status: "error",
              input: { data: big },
              error: { type: "Err", message: big },
            },
          },
        ],
      },
      {
        id: "sh1",
        type: "shell",
        shellID: "sh_1",
        status: "exited",
        command: big,
        output: { size: 0, truncated: false },
        time: { created: 120, completed: 130 },
      },
    ]);

    const prompt = out.find((e) => e.eventType === "agent.prompt.submitted")!;
    expect(prompt.fields.prompt_truncated).toBe("true");
    expect(Buffer.byteLength(String(prompt.payload.prompt_text), "utf8")).toBeLessThanOrEqual(MAX_PROMPT_BYTES);

    const called = out.find((e) => e.eventType === "agent.tool.called")!;
    expect(called.fields.input_truncated).toBe("true");
    expect(Buffer.byteLength(String(called.payload.input), "utf8")).toBeLessThanOrEqual(MAX_TOOL_INPUT_BYTES);

    const completed = out.find((e) => e.eventType === "agent.tool.completed")!;
    expect(completed.payload.error_truncated).toBe(true);
    expect(Buffer.byteLength(String(completed.payload.error_message), "utf8")).toBeLessThanOrEqual(
      MAX_ERROR_MESSAGE_BYTES,
    );

    const shell = out.find((e) => e.eventType === "agent.shell.ended")!;
    expect(shell.payload.command_truncated).toBe(true);
    expect(Buffer.byteLength(String(shell.payload.command), "utf8")).toBeLessThanOrEqual(MAX_SHELL_COMMAND_BYTES);
  });

  it("safely parses broken state JSON and keeps every id of an unfinished turn", () => {
    expect(parseCorrelatorState("{broken-json")).toEqual(createEmptyCorrelatorState());
    const ids = Array.from({ length: 6_000 }, (_, i) => `id_${i}`);
    expect(parseCorrelatorState(JSON.stringify({ emittedEventIds: ids, nextSeq: 6_000 })).emittedEventIds).toHaveLength(6_000);
  });

  const turn = (i: number): OpenCodeProjectedMessage[] => [
    { id: `u${i}`, type: "user", text: "q", time: { created: i * 10 + 1 } },
    { id: `a${i}`, type: "assistant", finish: "stop", time: { created: i * 10 + 2, completed: i * 10 + 3 } },
    { id: `i${i}`, type: "idle", outcome: "succeeded", time: { created: i * 10 + 4 } },
  ];
  const reload = (state: ReturnType<typeof createEmptyCorrelatorState>) =>
    parseCorrelatorState(JSON.stringify(state));

  it("never re-emits a long session and keeps its state small", () => {
    const history = Array.from({ length: 1_500 }, (_, i) => turn(i)).flat();
    let state = createEmptyCorrelatorState();
    expect(extractTelemetryFromMessages(CTX, state, history)).toHaveLength(7_500);
    expect(state).toEqual({ emittedEventIds: [], nextSeq: 7_500, settled: { messageId: "i1499", atMs: 14_994 } });

    state = reload(state);
    expect(extractTelemetryFromMessages(CTX, state, history)).toEqual([]);
    const next = extractTelemetryFromMessages(CTX, state, [...history, ...turn(1_500)]);
    expect(next).toHaveLength(5);
    expect(next[0].opencodeSeq).toBe(7_501);
  });

  it("does not re-emit history when a restored sandbox lacks the settled message", () => {
    const state = createEmptyCorrelatorState();
    extractTelemetryFromMessages(CTX, state, [...turn(1), ...turn(2)]);
    const events = extractTelemetryFromMessages(CTX, reload(state), [...turn(1), ...turn(3)]);
    expect(new Set(events.map((e) => e.turnId))).toEqual(new Set(["u3"]));
  });

  it("still reports a shell that ends after the idle of its turn", () => {
    const shell = (status: string): OpenCodeProjectedMessage =>
      ({ id: "s1", type: "shell", status, command: "sleep 9", exit: 0, time: { created: 5 } });
    let state = createEmptyCorrelatorState();
    extractTelemetryFromMessages(CTX, state, [shell("running"), ...turn(1)]);
    state = reload(state);
    const later = [shell("exited"), ...turn(1)];
    expect(extractTelemetryFromMessages(CTX, state, later).map((e) => e.eventType)).toEqual(["agent.shell.ended"]);
    expect(extractTelemetryFromMessages(CTX, reload(state), later)).toEqual([]);
  });

  it.each([
    ["shell", { status: "completed", exit: 3 }, { tool_status: "failed", error_type: "shell.exit", shell_exit_code: "3" }],
    ["shell", { status: "completed", timeout: true }, { tool_status: "failed", error_type: "shell.timeout" }],
    ["shell", { status: "completed", exit: 0 }, { tool_status: "success", shell_exit_code: "0" }],
    ["read", { exit: 3 }, { tool_status: "success" }],
  ])("derives the %s outcome from %o", (name, metadata, expected) => {
    const [done] = extractTelemetryFromMessages(CTX, createEmptyCorrelatorState(), [
      { id: "a1", type: "assistant", time: { created: 1 }, content: [{ type: "tool", id: "c1", name, state: { status: "completed", metadata } }] },
    ]).filter((e) => e.eventType === "agent.tool.completed");
    const { tool_status, error_type, shell_exit_code } = done.fields;
    expect(JSON.parse(JSON.stringify({ tool_status, error_type, shell_exit_code }))).toEqual(expected);
  });

  it("closes a running turn once when the sandbox is destroyed", () => {
    const running = turn(1).slice(0, 1).concat({ id: "a1", type: "assistant", time: { created: 12 } });
    let state = createEmptyCorrelatorState();
    const open = correlateMessages(CTX, state, running, 100);
    expect(open.openTurn).toBe(true);
    expect(open.events.some((e) => e.eventType === "agent.execution.completed")).toBe(false);

    const closed = correlateMessages(CTX, state, running, 111, { closeOpenTurn: "sandbox_released:user" });
    expect(closed.openTurn).toBe(false);
    expect(closed.events).toHaveLength(1);
    expect(closed.events[0]).toMatchObject({
      eventType: "agent.execution.completed",
      turnId: "u1",
      fields: { status: "interrupted", interrupt_reason: "sandbox_released:user", duration_ms: "100" },
    });

    state = reload(state);
    // A late idle for the same turn must not end it twice; the next turn is unaffected.
    const events = extractTelemetryFromMessages(CTX, state, [...running, turn(1)[2], ...turn(2)]);
    expect(events.filter((e) => e.eventType === "agent.execution.completed").map((e) => e.turnId)).toEqual(["u2"]);
  });

  it("does not close anything when no turn is running", () => {
    const { events } = correlateMessages(CTX, createEmptyCorrelatorState(), turn(1), 100, { closeOpenTurn: "x" });
    expect(events.filter((e) => e.eventType === "agent.execution.completed")).toHaveLength(1);
  });
});

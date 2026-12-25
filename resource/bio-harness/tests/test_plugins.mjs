// Standalone Node.js unit-test suite for resource/bio-harness (v65-oc-qw4 finalized release)
// Run: node resource/bio-harness/tests/test_plugins.mjs
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import budgetGuard, {
  FINALIZE_NOTICE,
  LOCK_NOTICE,
  SUBAGENT_LOCK_NOTICE,
} from "../plugins/budget-guard/index.js"
import seqOptions, {
  DEFAULT_REVEAL_ALL_AT,
  DEFAULT_VERIFY_READY_MAX_CALLS,
  DEFAULT_INACTIVE_REMIND_AT_CALL,
  VERIFY_READY_TAG,
  REDACTED_VERDICT_LINE,
  formatInactiveVerifierReminder,
  hasWorkspaceFiguresInDir,
  redactVerdictText,
  referencesVerdictsFile,
} from "../plugins/seq-options/index.js"
import {
  NOTICE as BENCH_NOTICE,
  TLS_NOTICE as BENCH_TLS_NOTICE,
} from "../plugins/bench-guard/index.js"

const HARNESS_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)))

const BENCH_TAG_UPPER_RE = /\b(LAB|SEE)\b/g
const BENCH_LEAK_TERM_RE = /\b(labbench|lab-bench|futurehouse|edisonscientific|seqqa|figqa|tableqa|suppqa|protocolqa|litqa|dbqa|patentqa|see-bio|bixbench)[a-z0-9_-]*/gi

function findLeakTerms(text) {
  const hits = []
  for (const m of String(text || "").matchAll(BENCH_TAG_UPPER_RE)) hits.push(m[0])
  for (const m of String(text || "").matchAll(BENCH_LEAK_TERM_RE)) hits.push(m[0])
  return hits
}

function extractStringLiterals(jsSrc) {
  const stripped = jsSrc.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1 ")
  const lits = []
  const re = /(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g
  for (const m of stripped.matchAll(re)) lits.push(m[0])
  return lits.join("\n")
}

function makeMockCtx(options = {}, directory = undefined) {
  const hooks = { session: {}, tool: {}, permission: {} }
  return {
    options,
    directory,
    hooks,
    session: { hook: async (name, fn) => { hooks.session[name] = fn } },
    tool: { hook: async (name, fn) => { hooks.tool[name] = fn } },
    permission: { hook: async (name, fn) => { hooks.permission[name] = fn } },
  }
}

function getResultText(ev) {
  const c = ev && ev.result && ev.result.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("\n")
  return ""
}

function lastMsgText(ev) {
  const m = ev && Array.isArray(ev.messages) && ev.messages[ev.messages.length - 1]
  if (!m) return ""
  if (typeof m.content === "string") return m.content
  if (Array.isArray(m.content)) return m.content.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("\n")
  return ""
}

// ===========================================================================
// Suite 1: budget-guard Non-Sequential (subDeny@51, fin@55, subLock@56, hardLock@62)
// ===========================================================================
async function testBudgetGuardNonSequential() {
  let checks = 0
  const origSeq = process.env.BIOAGENT_SEQ_OPTIONS
  delete process.env.BIOAGENT_SEQ_OPTIONS
  let fakeNow = 1_700_000_000_000
  const origNow = Date.now
  Date.now = () => fakeNow
  try {
    const startMs = fakeNow
    const ctx = makeMockCtx({
      maxRequests: 64,
      timeLimitSeconds: 3600,
      deadlineUnix: Math.floor((startMs + 3600 * 1000) / 1000),
      lockMode: "remove",
    })
    await budgetGuard.setup(ctx)
    fakeNow = startMs + 900 * 1000

    for (let c = 1; c <= 50; c++) {
      const ev = { sessionID: "S0", messages: Array.from({ length: c }, () => ({ role: "user", content: "x" })), tools: { shell: {} } }
      ctx.hooks.session.context(ev)
      assert.ok(!lastMsgText(ev).includes("without running blind"), "verifierNudge must never fire")
    }
    const perm50 = { action: "subagent", sessionID: "S0" }
    ctx.hooks.permission.evaluate(perm50)
    assert.notEqual(perm50.effect, "deny", "call 50 (callsLeft=14) MUST allow subagent spawn"); checks++

    ctx.hooks.session.context({ sessionID: "S0", messages: Array.from({ length: 51 }, () => ({ role: "user", content: "x" })), tools: { shell: {} } })
    const perm51 = { action: "subagent", sessionID: "S0" }
    ctx.hooks.permission.evaluate(perm51)
    assert.equal(perm51.effect, "deny", "call 51 (callsLeft=13 < 14) MUST deny subagent spawn"); checks++

    for (let c = 52; c <= 54; c++) {
      const ev = { sessionID: "S0", messages: Array.from({ length: c }, () => ({ role: "user", content: "x" })), tools: { shell: {} } }
      ctx.hooks.session.context(ev)
      assert.ok(!lastMsgText(ev).includes(FINALIZE_NOTICE), `call ${c} must NOT finalize`)
    }
    checks++

    const ev55 = { sessionID: "S0", messages: Array.from({ length: 55 }, () => ({ role: "user", content: "x" })), tools: { shell: {} } }
    ctx.hooks.session.context(ev55)
    assert.ok(lastMsgText(ev55).includes(FINALIZE_NOTICE), "call 55 MUST finalize"); checks++

    const s1_56 = { sessionID: "S1", messages: [{ role: "user", content: "v1" }], tools: { shell: {}, read: {} } }
    ctx.hooks.session.context(s1_56)
    assert.equal(Object.keys(s1_56.tools).length, 0, "Non-sequential MUST subLock S1 at call 56 (callsLeft=8)"); checks++
    assert.ok(lastMsgText(s1_56).includes(SUBAGENT_LOCK_NOTICE)); checks++

    for (let c = 57; c <= 61; c++) {
      const ev = { sessionID: "S0", messages: Array.from({ length: c }, () => ({ role: "user", content: "x" })), tools: { shell: {} } }
      ctx.hooks.session.context(ev)
      assert.equal(Object.keys(ev.tools).length, 1, `call ${c} must NOT hardLock primary yet`)
    }
    checks++

    const ev62 = { sessionID: "S0", messages: Array.from({ length: 62 }, () => ({ role: "user", content: "x" })), tools: { shell: {}, read: {} } }
    ctx.hooks.session.context(ev62)
    assert.equal(Object.keys(ev62.tools).length, 0, "Non-sequential MUST hardLock at call 62 (callsLeft=2)"); checks++
    assert.ok(lastMsgText(ev62).includes(LOCK_NOTICE)); checks++
  } finally {
    Date.now = origNow
    if (origSeq !== undefined) process.env.BIOAGENT_SEQ_OPTIONS = origSeq
  }
  return `${checks} assertions passed`
}

// ===========================================================================
// Suite 2: budget-guard Sequential (subAllow@58, subDeny@59, fin@61, subLock@61, hardLock@63)
// ===========================================================================
async function testBudgetGuardSequential() {
  let checks = 0
  const origSeq = process.env.BIOAGENT_SEQ_OPTIONS
  process.env.BIOAGENT_SEQ_OPTIONS = "1"
  let fakeNow = 1_700_000_000_000
  const origNow = Date.now
  Date.now = () => fakeNow
  try {
    const startMs = fakeNow
    const ctx = makeMockCtx({
      maxRequests: 64,
      timeLimitSeconds: 3600,
      deadlineUnix: Math.floor((startMs + 3600 * 1000) / 1000),
      lockMode: "remove",
    })
    await budgetGuard.setup(ctx)
    fakeNow = startMs + 900 * 1000

    for (let c = 1; c <= 58; c++) {
      const ev = { sessionID: "S0", messages: Array.from({ length: c }, () => ({ role: "user", content: "x" })), tools: { shell: {} } }
      ctx.hooks.session.context(ev)
      assert.ok(!lastMsgText(ev).includes(FINALIZE_NOTICE), `seq call ${c} must NOT finalize`)
    }
    const perm58 = { action: "subagent", sessionID: "S0" }
    ctx.hooks.permission.evaluate(perm58)
    assert.notEqual(perm58.effect, "deny", "seq call 58 (callsLeft=6) MUST allow subagent spawn"); checks++

    const ev59 = { sessionID: "S0", messages: Array.from({ length: 59 }, () => ({ role: "user", content: "x" })), tools: { shell: {} } }
    ctx.hooks.session.context(ev59)
    assert.ok(!lastMsgText(ev59).includes(FINALIZE_NOTICE), "seq call 59 must NOT finalize"); checks++
    const perm59 = { action: "subagent", sessionID: "S0" }
    ctx.hooks.permission.evaluate(perm59)
    assert.equal(perm59.effect, "deny", "seq call 59 (callsLeft=5 < 6) MUST deny subagent spawn"); checks++

    const s1_60 = { sessionID: "S1", messages: [{ role: "user", content: "v1" }], tools: { shell: {} } }
    ctx.hooks.session.context(s1_60)
    assert.equal(Object.keys(s1_60.tools).length, 1, "seq call 60 (callsLeft=4 > 3) keeps S1 unlocked"); checks++

    const s1_61 = { sessionID: "S1", messages: [{ role: "user", content: "v1" }, { role: "assistant", content: "v2" }], tools: { shell: {}, read: {} } }
    ctx.hooks.session.context(s1_61)
    assert.equal(Object.keys(s1_61.tools).length, 0, "seq call 61 (callsLeft=3 <= 3) MUST subLock S1"); checks++
    assert.ok(lastMsgText(s1_61).includes(SUBAGENT_LOCK_NOTICE)); checks++

    const s0_62 = { sessionID: "S0", messages: Array.from({ length: 60 }, () => ({ role: "user", content: "x" })), tools: { shell: {}, read: {} } }
    ctx.hooks.session.context(s0_62)
    assert.equal(Object.keys(s0_62.tools).length, 2, "seq call 62 (callsLeft=2 > 1) keeps S0 unlocked"); checks++
    assert.ok(lastMsgText(s0_62).includes(FINALIZE_NOTICE), "seq S0 gets independent FINALIZE_NOTICE"); checks++

    const s0_63 = { sessionID: "S0", messages: Array.from({ length: 61 }, () => ({ role: "user", content: "x" })), tools: { shell: {}, read: {} } }
    ctx.hooks.session.context(s0_63)
    assert.equal(Object.keys(s0_63.tools).length, 0, "seq call 63 (callsLeft=1 <= 1) MUST hardLock"); checks++
    assert.ok(lastMsgText(s0_63).includes(LOCK_NOTICE)); checks++
  } finally {
    Date.now = origNow
    if (origSeq === undefined) delete process.env.BIOAGENT_SEQ_OPTIONS
    else process.env.BIOAGENT_SEQ_OPTIONS = origSeq
  }
  return `${checks} assertions passed`
}

// ===========================================================================
// Suite 3: budget-guard Measured-Stall Replay + Healthy Non-FP
// ===========================================================================
async function testBudgetGuardMeasuredStall() {
  let checks = 0
  const dir = mkdtempSync(join(tmpdir(), "bio-harness-stall-"))
  const dbgPath = join(dir, "bg.jsonl")
  const origDbg = process.env.BUDGET_GUARD_DEBUG_LOG
  process.env.BUDGET_GUARD_DEBUG_LOG = dbgPath
  let fakeNow = 1_700_000_000_000
  const origNow = Date.now
  Date.now = () => fakeNow
  try {
    const startMs = fakeNow
    const ctx = makeMockCtx({
      maxRequests: 64,
      timeLimitSeconds: 3600,
      deadlineUnix: Math.floor((startMs + 3600 * 1000) / 1000),
      lockMode: "remove",
    })
    await budgetGuard.setup(ctx)
    for (let c = 1; c <= 24; c++) {
      ctx.hooks.session.context({ sessionID: "S0", messages: Array.from({ length: c }, () => ({ role: "user", content: "x" })), tools: { shell: {} } })
      fakeNow += 30 * 1000
      ctx.hooks.tool["execute.before"]({ sessionID: "S0", tool: "shell" })
    }
    fakeNow = startMs + 2900 * 1000
    ctx.hooks.session.context({ sessionID: "S0", messages: Array.from({ length: 25 }, () => ({ role: "user", content: "x" })), tools: { shell: {} } })
    fakeNow += 338 * 1000
    ctx.hooks.tool["execute.before"]({ sessionID: "S0", tool: "shell" })

    ctx.hooks.session.context({ sessionID: "S0", messages: Array.from({ length: 26 }, () => ({ role: "user", content: "x" })), tools: { shell: {} } })
    fakeNow += 20 * 1000
    ctx.hooks.tool["execute.before"]({ sessionID: "S0", tool: "shell" })

    const ev27 = { sessionID: "S0", messages: Array.from({ length: 27 }, () => ({ role: "user", content: "x" })), tools: { shell: {}, read: {} } }
    ctx.hooks.session.context(ev27)
    assert.equal(Object.keys(ev27.tools).length, 0, "Measured stall (338s) at remainingS=342s MUST trigger post_stall_wall"); checks++
    assert.ok(lastMsgText(ev27).includes(LOCK_NOTICE)); checks++
    const logs = readFileSync(dbgPath, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    assert.ok(logs.some((d) => d.hardLockReason === "post_stall_wall"), "post_stall_wall logged"); checks++
  } finally {
    Date.now = origNow
    if (origDbg === undefined) delete process.env.BUDGET_GUARD_DEBUG_LOG
    else process.env.BUDGET_GUARD_DEBUG_LOG = origDbg
    rmSync(dir, { recursive: true, force: true })
  }
  return `${checks} assertions passed`
}

// ===========================================================================
// Suite 4: budget-guard sawSubagentSinceLastPrimary Fix (380s verifier -> 0 false stall lock)
// ===========================================================================
async function testBudgetGuardPostSubagentNoFalseStall() {
  let checks = 0
  const dir = mkdtempSync(join(tmpdir(), "bio-harness-subgap-"))
  const dbgPath = join(dir, "bg.jsonl")
  const origDbg = process.env.BUDGET_GUARD_DEBUG_LOG
  process.env.BUDGET_GUARD_DEBUG_LOG = dbgPath
  let fakeNow = 1_700_000_000_000
  const origNow = Date.now
  Date.now = () => fakeNow
  try {
    const startMs = fakeNow
    const ctx = makeMockCtx({
      maxRequests: 64,
      timeLimitSeconds: 3600,
      deadlineUnix: Math.floor((startMs + 3600 * 1000) / 1000),
      lockMode: "remove",
    })
    await budgetGuard.setup(ctx)
    // Primary runs 6 healthy turns, then spawns verifier S1 without triggering execute.before on S0
    for (let c = 1; c <= 6; c++) {
      ctx.hooks.session.context({ sessionID: "S0", messages: Array.from({ length: c }, () => ({ role: "user", content: "x" })), tools: { shell: {} } })
      fakeNow += 25 * 1000
      ctx.hooks.tool["execute.before"]({ sessionID: "S0", tool: "shell" })
    }
    // Primary turn 7 dispatches subagent (note: measuredBySid[S0] stays false while S1 runs 380s!)
    fakeNow = startMs + 2800 * 1000
    ctx.hooks.session.context({ sessionID: "S0", messages: Array.from({ length: 7 }, () => ({ role: "user", content: "x" })), tools: { subagent: {} } })
    // Verifier S1 executes 10 turns taking 380s total (38s each — completely healthy!)
    for (let v = 1; v <= 10; v++) {
      ctx.hooks.session.context({ sessionID: "S1", messages: Array.from({ length: v }, () => ({ role: "user", content: "v" })), tools: { shell: {} } })
      fakeNow += 38 * 1000
      ctx.hooks.tool["execute.before"]({ sessionID: "S1", tool: "shell" })
    }
    // Now elapsed = 3180s (remainingS = 420s <= postStallRemS=480s), primary S0 resumes!
    // Without sawSubagentSinceLastPrimary, S0's unmeasured gap (380s >= 300s) would falsely trigger anyStallTurnSeen & post_stall_wall!
    const evResume = { sessionID: "S0", messages: Array.from({ length: 8 }, () => ({ role: "user", content: "x" })), tools: { shell: {}, read: {} } }
    ctx.hooks.session.context(evResume)
    assert.equal(Object.keys(evResume.tools).length, 2, "Post-subagent primary resume MUST NOT falsely hard-lock S0"); checks++
    const logs = readFileSync(dbgPath, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    assert.ok(logs.every((d) => !d.anyStallTurnSeen), "anyStallTurnSeen MUST remain false across 380s multi-turn verifier"); checks++
    assert.ok(logs.every((d) => d.hardLockReason !== "post_stall_wall"), "post_stall_wall MUST NOT fire after healthy verifier"); checks++
  } finally {
    Date.now = origNow
    if (origDbg === undefined) delete process.env.BUDGET_GUARD_DEBUG_LOG
    else process.env.BUDGET_GUARD_DEBUG_LOG = origDbg
    rmSync(dir, { recursive: true, force: true })
  }
  return `${checks} assertions passed (0 false anyStallTurnSeen / post_stall_wall after 380s verifier)`
}

// ===========================================================================
// Suite 5: seq-options (inactiveRemindAtCall=0 disabled, montage handoff, 3-layer blind isolation)
// ===========================================================================
const toolTurn = (text) => ({
  role: "tool",
  content: [{ type: "tool-result", result: { type: "text", value: text } }],
})

const lastToolText = (messages) => {
  const last = messages[messages.length - 1]
  const item = last && Array.isArray(last.content) ? last.content[last.content.length - 1] : null
  const res = item && item.result
  return res && typeof res.value === "string" ? res.value : ""
}

async function testSeqOptions() {
  let checks = 0
  assert.equal(DEFAULT_REVEAL_ALL_AT, 0.78); checks++
  assert.equal(DEFAULT_VERIFY_READY_MAX_CALLS, 58); checks++
  assert.equal(DEFAULT_INACTIVE_REMIND_AT_CALL, 0, "inactiveRemindAtCall default MUST be 0 (disabled)"); checks++

  const vMap = { A: { verdict: "false", ev: "Panel 2C shows decreased pERK phosphorylation under drug X" }, C: { verdict: "true", ev: "抑制率下降50%" } }
  const rLeak = redactVerdictText("cat option_verdicts.md\nA: false | Panel 2C shows\nC: true | 抑制率下降50%", vMap)
  assert.equal(rLeak.changed, true); checks++
  assert.ok(rLeak.text.split("\n").every((l) => l === REDACTED_VERDICT_LINE)); checks++
  assert.equal(redactVerdictText("A: true positive rate 0.85\nB. false discovery rate < 0.01", vMap).changed, false); checks++

  const origEnv = process.env.BIOAGENT_SEQ_OPTIONS
  process.env.BIOAGENT_SEQ_OPTIONS = "1"

  // Inactive mode with inactiveRemindAtCall=0 -> exits cleanly with 0 hooks registered!
  const dirIn = mkdtempSync(join(tmpdir(), "bio-harness-seq-in-"))
  try {
    writeFileSync(join(dirIn, "solver-prompt.txt"), "[Question text]:\nExplain Figure 1.\n")
    writeFileSync(join(dirIn, "fig1.png"), Buffer.from([137, 80, 78, 71]))
    assert.equal(hasWorkspaceFiguresInDir(dirIn), true); checks++
    const ctx = makeMockCtx({ inactiveRemindAtCall: 0 }, dirIn)
    await seqOptions.setup(ctx)
    assert.equal(ctx.hooks.session.context, undefined, "inactiveRemindAtCall=0 MUST register 0 session hooks in inactive mode"); checks++
    assert.equal(ctx.hooks.tool["execute.before"], undefined, "inactiveRemindAtCall=0 MUST register 0 tool hooks in inactive mode"); checks++
  } finally {
    rmSync(dirIn, { recursive: true, force: true })
  }

  // The selection rule does not wait for BIOAGENT_SEQ_OPTIONS: a conversation is
  // where it is needed, and no conversation sets that variable. Without it and
  // without the option, the plugin still registers nothing.
  const dirNoEnv = mkdtempSync(join(tmpdir(), "bio-harness-seq-noenv-"))
  try {
    delete process.env.BIOAGENT_SEQ_OPTIONS

    const bare = makeMockCtx({ inactiveRemindAtCall: 0 }, dirNoEnv)
    await seqOptions.setup(bare)
    assert.equal(bare.hooks.session.context, undefined, "no env and no option MUST register nothing"); checks++

    const ctx = makeMockCtx({ inactiveRemindAtCall: 0, multiSelectNote: true }, dirNoEnv)
    await seqOptions.setup(ctx)
    assert.ok(typeof ctx.hooks.session.context === "function", "multiSelectNote MUST arm without the env var"); checks++
    const multi = { messages: [{ role: "user", content: "Which statements about Figure 3 are correct?" }, toolTurn("ok")], sessionID: "S0" }
    await ctx.hooks.session.context(multi)
    assert.ok(lastToolText(multi.messages).includes("criterion -> marked letters -> final letters"),
      "the rule MUST reach the turn without the env var"); checks++
  } finally {
    process.env.BIOAGENT_SEQ_OPTIONS = "1"
    rmSync(dirNoEnv, { recursive: true, force: true })
  }

  // Inactive mode with multiSelectNote -> the selection rule reaches a turn that
  // asks for every letter, and only such a turn.
  const dirMs = mkdtempSync(join(tmpdir(), "bio-harness-seq-ms-"))
  try {
    writeFileSync(join(dirMs, "solver-prompt.txt"), "[Question text]:\nExplain Figure 1.\n")
    const ctx = makeMockCtx({ inactiveRemindAtCall: 0, multiSelectNote: true }, dirMs)
    await seqOptions.setup(ctx)
    assert.ok(typeof ctx.hooks.session.context === "function", "multiSelectNote MUST register a session hook"); checks++

    const multi = { messages: [{ role: "user", content: "下列关于图 2 的叙述，正确的有哪些？" }, toolTurn("ok")], sessionID: "S0" }
    await ctx.hooks.session.context(multi)
    assert.ok(lastToolText(multi.messages).includes("criterion -> marked letters -> final letters"),
      "a multi-select turn MUST carry the selection rule"); checks++

    const single = { messages: [{ role: "user", content: "下列关于图 2 的叙述，哪一项是正确的？" }, toolTurn("ok")], sessionID: "S0" }
    await ctx.hooks.session.context(single)
    assert.ok(!lastToolText(single.messages).includes("criterion -> marked letters"),
      "an explicit single-answer turn MUST NOT carry it"); checks++

    const plain = { messages: [{ role: "user", content: "Explain Figure 1." }, toolTurn("ok")], sessionID: "S0" }
    await ctx.hooks.session.context(plain)
    assert.ok(!lastToolText(plain.messages).includes("criterion -> marked letters"),
      "a turn with no selection cue MUST NOT carry it"); checks++
  } finally {
    rmSync(dirMs, { recursive: true, force: true })
  }

  // Active mode: sequential option lock + montage handoff + Layer 1-3 blind isolation
  const dirAct = mkdtempSync(join(tmpdir(), "bio-harness-seq-act-"))
  try {
    const promptTxt = `[Question text]:\nWhich of the following statements is true?\n[Options]:\nA. Alpha holds.\nB. Beta holds.\nPlease first provide the analysis process`
    writeFileSync(join(dirAct, "solver-prompt.txt"), promptTxt)
    writeFileSync(join(dirAct, "fig1.png"), Buffer.from([137, 80, 78, 71]))
    const ctx = makeMockCtx({ maxRequests: 64, timeLimitSeconds: 3600, deadlineUnix: Math.floor((Date.now() + 2500 * 1000) / 1000), revealAllAt: 0.99, verifyReadyMaxCalls: 58, inactiveRemindAtCall: 0 }, dirAct)
    await seqOptions.setup(ctx)
    ctx.hooks.session.context({ sessionID: "S0", messages: [{ role: "user", content: promptTxt }] })
    writeFileSync(join(dirAct, "option_verdicts.md"), "A: true | Panel 1A shows clear 2-fold upregulation\n")
    ctx.hooks.tool["execute.after"]({ sessionID: "S0", tool: "write", result: { content: "ok" } })
    writeFileSync(join(dirAct, "option_verdicts.md"), "A: true | Panel 1A shows clear 2-fold upregulation\nB: false | Panel 1B shows no change (p=0.81)\n")
    const evAll = { sessionID: "S0", tool: "write", result: { content: "ok" } }
    ctx.hooks.tool["execute.after"](evAll)
    assert.ok(getResultText(evAll).includes(VERIFY_READY_TAG) && getResultText(evAll).includes("--montage")); checks++
    assert.ok(!existsSync(join(dirAct, "option_verdicts.md")) && existsSync(join(dirAct, ".tmp", ".seq-options-verdicts.md")), "Layer 1 archive+unlink"); checks++
    assert.equal(referencesVerdictsFile({ command: "cat *.md" }), true); checks++
    assert.throws(() => ctx.hooks.tool["execute.before"]({ sessionID: "S1", tool: "shell", command: "cat .tmp/.seq-options-verdicts.md" })); checks++
  } finally {
    rmSync(dirAct, { recursive: true, force: true })
  }

  if (origEnv === undefined) delete process.env.BIOAGENT_SEQ_OPTIONS
  else process.env.BIOAGENT_SEQ_OPTIONS = origEnv

  return `${checks} assertions passed (inactiveRemindAtCall=0, montage handoff, 3-layer isolation)`
}

// ===========================================================================
// Suite 6: Hygiene (0 leak terms, 0 hardcoded internal paths), opencode.json & variant.json schema
// ===========================================================================
async function testHygieneAndConfig() {
  let checks = 0
  const agBuf = readFileSync(join(HARNESS_DIR, "AGENTS.md"))
  const agTxt = agBuf.toString("utf8")
  assert.ok(agBuf.length >= 20000 && agBuf.length <= 24576, `AGENTS.md must be 20KB..24.5KB (got ${agBuf.length}B)`); checks++
  assert.deepEqual(findLeakTerms(agTxt), [], `AGENTS.md MUST have 0 benchmark/leak terms; found: ${findLeakTerms(agTxt).join(", ")}`); checks++

  assert.deepEqual(findLeakTerms(BENCH_NOTICE + "\n" + BENCH_TLS_NOTICE), []); checks++
  for (const plug of ["budget-guard", "seq-options", "search-guard", "img-fit", "pdf-guard", "flatten-alpha", "sync-subagent"]) {
    const src = readFileSync(join(HARNESS_DIR, "plugins", plug, "index.js"), "utf8")
    const hits = findLeakTerms(extractStringLiterals(src))
    assert.deepEqual(hits, [], `plugins/${plug}/index.js MUST have 0 benchmark/leak terms; found: ${hits.join(", ")}`)
    checks++
  }
  assert.deepEqual(findLeakTerms(formatInactiveVerifierReminder(true) + "\n" + formatInactiveVerifierReminder(false)), []); checks++

  const ocRaw = readFileSync(join(HARNESS_DIR, "opencode.json"), "utf8")
  assert.ok(!ocRaw.includes("/" + "mnt/"), "opencode.json MUST NOT contain hardcoded mount paths"); checks++
  const oc = JSON.parse(ocRaw)
  assert.equal(oc.mcp.servers.deepseek.command[0], "python3", "MCP python command must be portable 'python3'"); checks++
  assert.ok(oc.provider.bioagent.models["DeepSeek-V4.1-Flash"], "DeepSeek-V4.1-Flash model defined"); checks++
  assert.ok(oc.provider.bioagent.models["qwen4-35b-a3b"], "qwen4-35b-a3b model defined"); checks++
  assert.ok(oc.provider.bioagent.models["qwen3.6-35b-a3b"], "qwen3.6-35b-a3b model defined"); checks++
  assert.ok(oc.agents.bioeval && oc.agents.verifier && !oc.agents.tiebreaker, "bioeval + verifier only (no tiebreaker)"); checks++
  const seqOpt = oc.plugins.find((p) => p.package === "./.oc-plugins/seq-options").options
  assert.equal(seqOpt.inactiveRemindAtCall, 0, "opencode.json inactiveRemindAtCall must be 0"); checks++
  assert.equal(oc.websearch?.provider, "tinyfish", "opencode.json websearch.provider must be tinyfish"); checks++
  assert.ok(oc.plugins.some((p) => p.package === "./.oc-plugins/sync-subagent"), "opencode.json must register sync-subagent"); checks++
  const hc = JSON.parse(readFileSync(join(HARNESS_DIR, "harness-config.json"), "utf8"))
  assert.equal(hc.websearch?.provider, "tinyfish", "harness-config.json websearch.provider must be tinyfish"); checks++
  assert.equal(hc.plugins.length, 8, "harness-config.json must register 8 plugins"); checks++
  assert.ok(existsSync(join(HARNESS_DIR, "search-note.md")), "search-note.md must exist"); checks++
  assert.ok(existsSync(join(HARNESS_DIR, "stage-case.py")), "stage-case.py must exist"); checks++
  assert.ok(existsSync(join(HARNESS_DIR, "tencent_search_mcp.py")), "tencent_search_mcp.py must exist"); checks++
  assert.ok(existsSync(join(HARNESS_DIR, "search-note-tencent.md")), "search-note-tencent.md must exist"); checks++
  assert.ok(existsSync(join(HARNESS_DIR, "PRE-ENV-VARS.md")), "PRE-ENV-VARS.md must exist"); checks++
  assert.ok(hc.mcp?.servers?.web, "harness-config.json must register mcp.servers.web"); checks++

  const vj = JSON.parse(readFileSync(join(HARNESS_DIR, "variant.json"), "utf8"))
  assert.equal(vj.name, "v65-oc-qw4"); checks++
  assert.equal(vj.harness, "opencode"); checks++
  let mapped = 0
  for (const mapping of Object.values(vj.files)) {
    for (const src of Object.keys(mapping)) {
      assert.ok(existsSync(join(HARNESS_DIR, src)), `Missing mapped source in bio-harness: ${src}`)
      mapped++
    }
  }
  assert.equal(mapped, 14); checks++

  return `${checks} assertions passed (0 leak terms, portable python3, 3 models, 14/14 mapped files, 8 plugins)`
}

/**
 * The selection rule, measured against the questions it is for.
 *
 * The earlier version of this rule was tested only on sentences written for the
 * test, and passed while firing on none of the real cases: all four choice
 * cases ask "判断下列...的是" with no number, which matched neither cue. So this
 * suite reads the shipped prompts instead of inventing wording.
 */
async function testSelectionRuleOnRealCases() {
  let checks = 0
  const seq = await import("../plugins/seq-options/index.js")
  const casesDir = join(HARNESS_DIR, "cases")
  const prompts = new Map()
  for (const name of readdirSync(casesDir).sort()) {
    const file = join(casesDir, name, "input", "prompt.txt")
    if (existsSync(file)) prompts.set(name, readFileSync(file, "utf8"))
  }
  assert.ok(prompts.size >= 10, `expected the ten cases, found ${prompts.size}`); checks++

  // The four that carry options get the rule; the six lab cases must not.
  for (const [name, text] of prompts) {
    const hasOptions = seq.hasOptionBlock(text)
    const armed = seq.wantsEveryLetter(text) || seq.countUndeclared(text)
    if (/_see_/.test(name)) {
      assert.ok(hasOptions, `${name} MUST be seen to carry an options block`); checks++
      assert.ok(armed, `${name} MUST arm the selection rule`); checks++
    } else {
      assert.ok(!armed, `${name} MUST NOT arm the selection rule`); checks++
    }
  }

  // The count is not guessable from the wording: T07's key is one letter and
  // T08/T10 are three, with the same phrasing. So the rule that fires on them
  // must not tell the model to expect more than one.
  const t07 = prompts.get("T07_see_biophysics_single")
  assert.ok(t07 && seq.countUndeclared(t07),
    "T07 MUST still be detected -- the switch decides whether the rule runs, the detector must stay correct"); checks++
  assert.ok(!seq.wantsEveryLetter(t07), "T07 MUST NOT take the every-letter rule"); checks++
  assert.ok(!/more than one/i.test(seq.UNDECLARED_COUNT_NOTE),
    "the undeclared-count rule MUST NOT predict the number of letters"); checks++
  assert.ok(/verdict for every one of them/i.test(seq.UNDECLARED_COUNT_NOTE),
    "the undeclared-count rule MUST ask for a verdict per option"); checks++

  // An explicit single-answer question keeps its single answer, and an explicit
  // every-statement question still gets the stronger rule.
  const single = "下列说法中，哪一项是正确的？\n[Options]:\nA. a\nB. b\nC. c\nD. d"
  assert.ok(!seq.countUndeclared(single) && !seq.wantsEveryLetter(single),
    "an explicit single-answer question MUST arm nothing"); checks++
  const every = "下列叙述正确的有哪些？\n[Options]:\nA. a\nB. b\nC. c\nD. d"
  assert.ok(seq.wantsEveryLetter(every), "an explicit every-statement question MUST arm the stronger rule"); checks++

  // Options are what make a question a selection; prose alone is not.
  // The detector being right does not mean the rule runs. It is off unless
  // asked for: measured on these same ten cases it fixed T09 and broke T07, so
  // what ships is the detector plus a switch, not the behaviour.
  const cfg = JSON.parse(readFileSync(join(HARNESS_DIR, "harness-config.json"), "utf8"))
  const seqPlugin = cfg.plugins.find((pl) => JSON.stringify(pl).includes("seq-options"))
  assert.equal(seqPlugin.options.undeclaredCountNote, false,
    "the undeclared-count rule MUST ship off"); checks++
  const src = readFileSync(join(HARNESS_DIR, "plugins", "seq-options", "index.js"), "utf8")
  assert.ok(/undeclaredCountNote && countUndeclared\(userText\)/.test(src),
    "the rule MUST be behind the switch at the injection site, not merely configurable"); checks++
  assert.ok(/BIOAGENT_UNDECLARED_COUNT/.test(src),
    "an env override MUST exist so re-measuring does not need a new image"); checks++

  assert.ok(!seq.countUndeclared("判断下列说法中正确的是：请展开论述。"),
    "a judgement phrase without options MUST arm nothing"); checks++

  return `${checks} checks, ${prompts.size} shipped prompts read`
}


// Suite 8. The search credential has to clear three independent filters, each
// in a different file, and nothing made them agree. bio19 shipped with the
// gateway fallback and the proxy both correct and still answered 401, because
// the entrypoint never passed the variable the fallback reads. The three:
//
//   1. the control-plane gate  (apps/api/src/broker/config.ts) decides which
//      names may enter a sandbox at all
//   2. the entrypoint allowlist decides which of those reach the search server
//   3. tencent_search_mcp.py decides which one it reads
//
// A name has to clear all three, and the gate refuses every other name the
// allowlist carries. So this is not one guard among many -- it is the only
// path, and that is what this suite pins.
function testSearchCredentialPath() {
  const root = resolve(HARNESS_DIR, "..", "..")
  const entrypoint = readFileSync(
    join(root, "deploy", "opencode-bio", "entrypoint.bio17.sh"), "utf8")
  const mcp = readFileSync(join(HARNESS_DIR, "tencent_search_mcp.py"), "utf8")
  const gate = readFileSync(
    join(root, "apps", "api", "src", "broker", "config.ts"), "utf8")

  // The allowlist jq passes to the search MCP server.
  const block = entrypoint.match(/\(\.key \| IN\(([\s\S]*?)\)\)/)
  assert.ok(block, "cannot find the entrypoint allowlist -- it was renamed or restructured")
  const allowed = [...block[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1])
  assert.ok(allowed.length >= 5, `allowlist looks truncated: ${allowed.join(",")}`)

  // The names the MCP reads for its credential, in the gateway branch.
  const read = [...mcp.matchAll(/environ\.get\('(INNOSCALE_[A-Z0-9_]+)'\)/g)].map((m) => m[1])
  assert.ok(read.length > 0, "tencent_search_mcp.py reads no INNOSCALE_* credential")

  // Rebuild the gate from config.ts rather than restating it, so a change
  // there is a change here.
  const pat = (name) => {
    const m = gate.match(new RegExp(`const ${name} = (/[^\\n]*/)[a-z]*;`))
    assert.ok(m, `cannot find ${name} in broker/config.ts`)
    return new RegExp(m[1].slice(1, m[1].lastIndexOf("/")))
  }
  const shaped = pat("SECRET_SHAPED"), sub = pat("SECRET_SUBSTRING"), pre = pat("SECRET_PREFIX")
  const refused = (k) => shaped.test(k) || sub.test(k) || pre.test(k)
  const exempt = (k) => k.startsWith("INNOSCALE_RELAY_")
  const canEnter = (k) => exempt(k) || !refused(k)

  // INNOSCALE_SEARCH_URL is an address, not a credential: counting it here is
  // how the first version of this suite stayed green with the entrypoint line
  // removed -- the exact state that answered 401 in a sandbox.
  const ADDRESS = "INNOSCALE_SEARCH_URL"
  const usable = read.filter((k) => k !== ADDRESS && allowed.includes(k) && canEnter(k))
  assert.ok(usable.length > 0,
    `no credential can reach the search server -- it would get an address and 401.\n` +
    `  entrypoint passes : ${allowed.join(", ")}\n` +
    `  the MCP reads     : ${read.join(", ")}\n` +
    `  of those, able to enter a sandbox: ${read.filter(canEnter).join(", ") || "(none)"}`)

  // And state the shape of the trap, so removing the one working name fails
  // here rather than in a sandbox: every other allowlisted name is refused.
  const others = allowed.filter((k) => k !== ADDRESS && !usable.includes(k))
  assert.ok(others.length > 0 && others.every(refused),
    `expected every other allowlisted name to be refused by the gate; ` +
    `these are not: ${others.filter((k) => !refused(k)).join(", ")}`)

  console.log(`     allowlist ${allowed.length} 个, MCP 读 ${read.join("/")}, 可用 ${usable.join("/")}`)
  console.log(`     其余 ${others.length} 个全部被门禁拒绝,所以这条路是唯一的`)
  return `${allowed.length} allowlisted, ${usable.length} can carry the credential, ${others.length} refused`
}

// Suite 9: bio22/bio23 native conversation-mode sequential review (conversationSeqOptions + P0/P1/P2 hardening)
async function testConversationSeqOptions() {
  let checks = 0
  const seq = await import("../plugins/seq-options/index.js")
  const cfg = JSON.parse(readFileSync(join(HARNESS_DIR, "harness-config.json"), "utf8"))
  const seqPlugin = cfg.plugins.find((pl) => JSON.stringify(pl).includes("seq-options"))
  assert.equal(seqPlugin.options.conversationSeqOptions, true,
    "bio23 harness-config.json MUST enable conversationSeqOptions"); checks++

  // 1. Measured on all 10 shipped prompts: 4/4 choice cases parsed, 0/6 non-choice cases parsed
  const casesDir = join(HARNESS_DIR, "cases")
  for (const name of readdirSync(casesDir).sort()) {
    const file = join(casesDir, name, "input", "prompt.txt")
    if (!existsSync(file)) continue
    const text = readFileSync(file, "utf8")
    const mcq = seq.extractConversationMCQ(text)
    if (/_see_/.test(name)) {
      assert.ok(mcq && mcq.letters.length >= 4, `${name} MUST parse as conversation MCQ`); checks++
    } else {
      assert.equal(mcq, null, `${name} MUST NOT parse as conversation MCQ`); checks++
    }
  }

  // 2. Genuine natural-layout MCQs (CN & EN) match; superlative & adversarial non-MCQ prompts MUST NOT hijack (P0)
  const natCn = "根据下方实验结果图，以下关于蛋白 X 功能的说法，正确的是：\nA. 处理组升高\nB. 定位在线粒体\nC. 敲除后凋亡减少\nD. 对照组不变\n\n请先给出分析再回答。"
  const natEn = "Which of the following statements about Figure 2 are correct?\n(A) Expression increases after knockout\n(B) Protein localizes to mitochondria\n(C) Apoptosis decreases in mutant\n(D) Control stays unchanged"
  const natCnParen = "下列关于细胞凋亡的叙述错误的是？\n（A）Caspase-3 活化\n（B）膜电位升高\n（C）核染色质固缩\n（D）DNA 梯状降解"
  const natCnNoSpace = "选择下列正确的选项：\nA.处理组升高\nB.定位在线粒体\nC.敲除后凋亡减少\nD.对照组不变"
  const natBold = "Identify all true statements about Figure 2:\n**A.** Expression rises\n**B.** Localized in nucleus\n**C.** Control drops\n**D.** Error bars show SD\nE: 50 mM Tris-HCl buffer"
  assert.equal(seq.extractConversationMCQ(natCn)?.layout, "natural"); checks++
  assert.equal(seq.extractConversationMCQ(natEn)?.layout, "natural"); checks++
  assert.equal(seq.extractConversationMCQ(natCnParen)?.layout, "natural"); checks++
  assert.equal(seq.extractConversationMCQ(natCnNoSpace)?.layout, "natural"); checks++
  const boldMcq = seq.extractConversationMCQ(natBold)
  assert.ok(boldMcq && boldMcq.layout === "natural" && boldMcq.letters.join("") === "ABCD",
    "Bold natural MCQ with E: buffer line MUST stay 4 options (ABCD), never split into fake E"); checks++

  const nonMcqAdversarial = [
    "Please analyze this matrix and output:\nA. Volcano plot\nB. Boxplot\nC. CSV table",
    "以下哪项是对该图最合理的解释？\nA. 甲\nB. 乙\nC. 丙\nD. 丁",
    "以下哪项说法最不正确？\nA. 甲\nB. 乙\nC. 丙\nD. 丁",
    "下列哪项推论最不合理？\nA. 甲\nB. 乙\nC. 丙\nD. 丁",
    "请帮我核查以下实验结论是否准确，并逐条给出修改建议：\nA: 处理组升高\nB: 定位在线粒体\nC: 敲除后凋亡减少",
    "下面这段论文解读中存在一处表述不准确，请结合图1的三个子图帮我润色成英文：\nA: 细胞增殖曲线\nB: 流式凋亡散点图\nC: Western blot 条带",
    "请逐一检查下面三个实验组的分析是否合理，并给出改进方案：\nA. 野生型对照组\nB. 基因敲除组\nC. 过表达挽救组",
    "Please verify whether the interpretation is accurate for each of these three conditions and rewrite the results section:\nA. Wild-type control\nB. Knockout\nC. Rescue",
    "Please check if the statement in each section is consistent with our supplementary table and edit accordingly:\nA. Introduction: ...\nB. Methods: ...\nC. Results: ...",
    "We need to make sure our claim about buffer stability is supported across all three protocols:\nA) PBS...\nB) TBS-T...\nC) HEPES...",
    "Ensure the CLI option validation is correct for these three inputs:\nA. Empty string\nB. Negative integer\nC. Non-UTF8 bytes",
    "请帮我检查命令行选项的参数校验是否正确，覆盖下面三种边界输入并补单测：\nA. 空字符串\nB. 负数\nC. 超长输入",
    "请简述下列三个结论成立的分子机制：\nA. 结论一\nB. 结论二\nC. 结论三",
    "Verify our conclusion is valid for all three datasets:\nA, TCGA-BRCA\nB, TCGA-LUAD\nC, GTEx-Normal",
    // Round-2 P1-2 adversarial prompts (structured polish/rewrite, translation, proofreading, teaching analysis)
    "请润色以下文本，确保每条说法准确流畅：\n[Options]:\nA. 说法1\nB. 说法2\nC. 说法3",
    "Please rewrite and polish this question so every statement is clear:\n[Question text]:\nWhich of the following statements is correct?\n[Options]:\nA. One\nB. Two\nC. Three\nD. Four",
    "请把下面这道题翻译成英文：\n下列关于细胞凋亡的说法正确的是：\nA. 一\nB. 二\nC. 三\nD. 四",
    "Translate the following MCQ into Chinese:\nWhich of the following statements is true?\nA. One\nB. Two\nC. Three\nD. Four",
    "请帮我判断以下三条论文草稿陈述是否准确，如有错误请指出并修改：\nA. 一\nB. 二\nC. 三",
    "Please proofread the following statements and fix any factual errors:\nWhich statements are accurate?\nA. One\nB. Two\nC. Three",
    "请帮我为以下这道生物题撰写教学解析，并指出每个干扰项的命题陷阱：\n下列关于图2的说法正确的是：\nA. 一\nB. 二\nC. 三\nD. 四",
  ]
  for (const [idx, prompt] of nonMcqAdversarial.entries()) {
    assert.equal(seq.extractConversationMCQ(prompt), null, `adversarial non-MCQ #${idx} MUST NOT trigger`); checks++
  }

  // 3. P1 #1 + Round-2 P1-3: Trailing notes / paths / single-newline / repeated A. / indented sub-bullets
  const trailCases = [
    ["[Question text]:\n根据图2，判断下列说法中正确的是：\n\n[Options]:\nA. 甲成立\nB. 乙成立\nC. 丙成立\nD. 丁成立\n\nNote: the figure is at /workspace/fig2.png and paper at /workspace/paper.pdf.", "/workspace/fig2.png"],
    ["根据图3，判断下列关于该实验的说法正确的是：\nA. 甲成立\nB. 乙成立\nC. 丙成立\nD. 丁成立\n\n附图在 /workspace/images/fig3.png，请用英文作答。", "/workspace/images/fig3.png"],
    ["根据图3，判断下列关于该实验的说法正确的是：\nA. 甲成立\nB. 乙成立\nC. 丙成立\nD. 丁成立\n附图在 /workspace/images/fig3.png，请先分析再给出最终答案。", "/workspace/images/fig3.png"],
    ["Which of the following statements are supported?\nA. Claim 1\nB. Claim 2\nC. Claim 3\nD. Claim 4\n\nPlease explain your reasoning and cite exact panels.", "cite exact panels"],
    ["[Question text]:\n根据表1，判断下列说法正确的是：\n\n[Options]:\nA. 1\nB. 2\nC. 3\nD. 4\n\nAdditional context: use /workspace/table1.xlsx for exact values.", "/workspace/table1.xlsx"],
    ["根据图4，判断下列关于该实验的说法正确的是：\nA. 甲成立\nB. 乙成立\nC. 丙成立\nD. 丁成立\n\nA. 附图1路径：/workspace/fig1.png", "/workspace/fig1.png"],
  ]
  for (const [prompt, mustKeep] of trailCases) {
    const parsed = seq.extractConversationMCQ(prompt)
    assert.ok(parsed && parsed.letters.length === 4, "trailing-note MCQ MUST parse cleanly"); checks++
    assert.ok(!parsed.block.includes(mustKeep), `trailing note '${mustKeep}' MUST NOT be swallowed into option block`); checks++
  }
  const subBulletMcq = seq.extractConversationMCQ("根据图5，判断下列说法正确的是：\nA. 甲\nB. 乙\nC. 丙\nD. 丁成立，具体包括：\n\n  - 子条件1：荧光增强\n  - 子条件2：核定位")
  assert.ok(subBulletMcq && subBulletMcq.options[3].includes("子条件2"),
    "Indented sub-bullets inside Option D MUST stay inside Option D"); checks++

  // 4. Full 5-step conversation lifecycle + P1 #2 (Turn-2 MCQ) + P1 #3 (session/verifier isolation)
  //    + P1 #4 (compaction before & after allShown) + P1 #5 (eval fallback) + P2 #1/#3
  const origSeq = process.env.BIOAGENT_SEQ_OPTIONS
  const origConv = process.env.BIOAGENT_CONV_SEQ_OPTIONS
  delete process.env.BIOAGENT_SEQ_OPTIONS
  delete process.env.BIOAGENT_CONV_SEQ_OPTIONS
  const dir = mkdtempSync(join(tmpdir(), "bio-harness-conv-seq-"))
  try {
    writeFileSync(join(dir, "fig1.png"), Buffer.from([137, 80, 78, 71]))
    const ctx = makeMockCtx({
      inactiveRemindAtCall: 0,
      multiSelectNote: true,
      undeclaredCountNote: false,
      conversationSeqOptions: true,
      revealAllAt: 0.99,
    }, dir)
    await seqOptions.setup(ctx)

    // P1 #2: Turn-1 non-MCQ followed by Turn-2 MCQ in the same session activates cleanly
    const turn1 = { role: "user", content: "先帮我看看工作区里的图1是什么实验。" }
    const evT1 = { sessionID: "S_T2", messages: [turn1] }
    ctx.hooks.session.context(evT1)
    assert.equal(evT1.messages[0].content, "先帮我看看工作区里的图1是什么实验。"); checks++
    const evT2 = {
      sessionID: "S_T2",
      messages: [
        { role: "user", content: "先帮我看看工作区里的图1是什么实验。" },
        { role: "assistant", content: "图1展示了蛋白X在敲除前后的表达水平。" },
        { role: "user", content: natCn },
      ],
    }
    ctx.hooks.session.context(evT2)
    assert.ok(evT2.messages[2].content.includes("Options shown so far (1 of 4)") && !evT2.messages[2].content.includes("B. 定位在线粒体"),
      "Turn-2 MCQ after Turn-1 non-MCQ MUST activate and mask B-D"); checks++

    // P1 #4 (before allShown): Compaction masks unrevealed options AND re-injects current option B after compaction
    writeFileSync(join(dir, "option_verdicts.md"), "A: true | 图1A显示处理组蛋白X升高2.3倍\n")
    const rA = { sessionID: "S_T2", tool: "write", result: { content: "ok" } }
    ctx.hooks.tool["execute.after"](rA)
    assert.ok(getResultText(rA).includes("Next option (B, 2 of 4)")); checks++

    const compactPre = {
      sessionID: "S_T2",
      messages: [
        { role: "user", content: "先帮我看看工作区里的图1是什么实验。" },
        { role: "user", content: natCn },
      ],
    }
    ctx.hooks.session.compaction(compactPre)
    assert.ok(!compactPre.messages[1].content.includes("B. 定位在线粒体") && !compactPre.messages[1].content.includes("C. 敲除后凋亡减少"),
      "Pre-reveal compaction MUST mask unrevealed options B-D before summarizer"); checks++
    // P1-1: Pre-reveal compaction persists active Option B across Call 1 -> non-verdict shell -> Call 2!
    const postCompactCtx = { sessionID: "S_T2", messages: [{ role: "user", content: "<conversation-checkpoint>\nSummary of earlier turns\n</conversation-checkpoint>" }] }
    ctx.hooks.session.context(postCompactCtx)
    const postCompactTxt = JSON.stringify(postCompactCtx.messages)
    assert.ok(postCompactTxt.includes("B. 定位在线粒体") && !postCompactTxt.includes("C. 敲除后凋亡减少"),
      "Post-compaction Call 1 MUST re-inject current option B without leaking C/D"); checks++
    const nonVerdictTool = { sessionID: "S_T2", tool: "shell", result: { content: "fig1.png" } }
    ctx.hooks.tool["execute.after"](nonVerdictTool)
    assert.ok(getResultText(nonVerdictTool).includes("B. 定位在线粒体") && !getResultText(nonVerdictTool).includes("C. 敲除后凋亡减少"),
      "Non-verdict tool after compaction MUST persist active Option B into tool history"); checks++

    // Complete verdicts B, C, D -> full reveal uses FORMAT_REMINDER_NATURAL (P2 #3) and archives verdicts
    writeFileSync(join(dir, "option_verdicts.md"), "A: true | 图1A显示处理组蛋白X升高2.3倍\nB: false | 免疫荧光显示核定位\nC: true | 敲除后凋亡率降低\nD: true | 对照组无变化\n")
    ctx.hooks.tool["execute.after"]({ sessionID: "S_T2", tool: "write", result: { content: "ok" } })
    ctx.hooks.tool["execute.after"]({ sessionID: "S_T2", tool: "write", result: { content: "ok" } })
    const rD = { sessionID: "S_T2", tool: "write", result: { content: "ok" } }
    ctx.hooks.tool["execute.after"](rD)
    const revealTxt = getResultText(rD)
    assert.ok(revealTxt.includes("All 4 options are shown") && revealTxt.includes(VERIFY_READY_TAG)); checks++
    assert.ok(!revealTxt.includes("[Output format]") && revealTxt.includes(seq.FORMAT_REMINDER_NATURAL),
      "Natural conversation MCQ without [Output format] MUST use FORMAT_REMINDER_NATURAL"); checks++
    assert.ok(!existsSync(join(dir, "option_verdicts.md")) && existsSync(join(dir, ".tmp", ".seq-options-verdicts.md"))); checks++

    // Round-2 P0-1: budget-guard synthetic `[budget]` user push after allShown MUST NOT retire MCQ or drop isolation!
    ctx.hooks.session.compaction({ sessionID: "S_T2", messages: [] })
    const evBudgetPush = {
      sessionID: "S_T2",
      messages: [
        { role: "user", content: "<conversation-checkpoint>\nsummary\n</conversation-checkpoint>" },
        { role: "user", content: [{ type: "text", text: "[budget] FINALIZE NOW (calls left: 9): synthesize final answer." }] },
      ],
    }
    ctx.hooks.session.context(evBudgetPush)
    assert.ok(JSON.stringify(evBudgetPush.messages).includes("All 4 options are shown"),
      "P0-1: synthetic [budget] user message after compaction MUST NOT retire MCQ or suppress renderReveal()"); checks++

    // P1 #3a: Verifier blocked even after budget-guard synthetic push and even if later hook omits ev.agent
    ctx.hooks.tool["execute.before"]({ sessionID: "S_T2", tool: "subagent" })
    const evVer = { sessionID: "S_V1", agent: "verifier", messages: [{ role: "user", content: natCn }] }
    ctx.hooks.session.context(evVer)
    assert.equal(evVer.messages[0].content, natCn, "verifier prompt MUST stay unblinded"); checks++
    assert.throws(() => ctx.hooks.tool["execute.before"]({ sessionID: "S_V1", agent: "verifier", tool: "shell", command: "cat .tmp/.seq-options-verdicts.md" })); checks++

    // P1 #3b + P1-4: Concurrent primary session S_CONC arms cleanly AND is not auto-advanced by another session's verdict file
    const evConc = { sessionID: "S_CONC", messages: [{ role: "user", content: natEn }] }
    ctx.hooks.session.context(evConc)
    assert.ok(evConc.messages[0].content.includes("Options shown so far (1 of 4)"),
      "Concurrent primary user session MUST arm its own sequential review, not be misclassified as child"); checks++
    assert.doesNotThrow(() => ctx.hooks.tool["execute.before"]({ sessionID: "S_CONC", tool: "shell", command: "ls *.md" })); checks++

    // Finish S_T2 subagent; late S_V1 tool call omitting ev.agent is STILL blocked (childSids remembered)
    ctx.hooks.tool["execute.after"]({ sessionID: "S_T2", tool: "subagent", result: { content: "done" } })
    assert.throws(() => ctx.hooks.tool["execute.before"]({ sessionID: "S_V1", tool: "shell", command: "cat option_verdicts.md" }),
      "Verifier sid MUST remain isolated even if subagentInFlight=0 and ev.agent is omitted"); checks++

    // P1 #3c: Non-MCQ session S_NONMCQ spawning verifier V_NONMCQ MUST NOT be blocked on `cat *.md`
    const evNon = { sessionID: "S_NONMCQ", messages: [{ role: "user", content: "Summarize README.md" }] }
    ctx.hooks.session.context(evNon)
    ctx.hooks.tool["execute.before"]({ sessionID: "S_NONMCQ", tool: "subagent" })
    assert.doesNotThrow(() => ctx.hooks.tool["execute.before"]({ sessionID: "V_NONMCQ", agent: "verifier", tool: "shell", command: "cat *.md" }),
      "Non-MCQ session's verifier MUST NOT suffer cross-session wildcard blocking"); checks++
    ctx.hooks.tool["execute.after"]({ sessionID: "S_NONMCQ", tool: "subagent", result: { content: "ok" } })

    // P0-3 + P1-5: Post-compaction Turn-3 MCQ2 retires MCQ1 (no old reveal leak!) AND arms MCQ2 freshly!
    const natMcq2 = "根据图 9，以下关于蛋白 Y 功能的说法，正确的是：\nA. Y1 升高\nB. Y2 核转位\nC. Y3 抑制凋亡\nD. Y4 不变"
    const evCompactT3 = {
      sessionID: "S_T2",
      messages: [
        { role: "user", content: "<conversation-checkpoint>\nEarlier turns including MCQ1.\n</conversation-checkpoint>" },
        { id: "msg_t3_mcq2", role: "user", content: natMcq2 },
      ],
    }
    ctx.hooks.session.context(evCompactT3)
    const t3Txt = evCompactT3.messages[1].content
    assert.ok(t3Txt.includes("Options shown so far (1 of 4)") && t3Txt.includes("A. Y1 升高") && !t3Txt.includes("B. Y2 核转位"),
      "P0-3: Post-compaction Turn-3 MCQ2 MUST retire MCQ1 and mask MCQ2 B-D"); checks++
    assert.ok(!JSON.stringify(evCompactT3.messages).includes("处理组升高"),
      "P0-3: Old MCQ1 reveal MUST NOT leak into Turn-3 after compaction"); checks++

    // P1-5: Retiring an MCQ allows Turn-next multi-select prompt without options to receive MULTI_SELECT_NOTE
    writeFileSync(join(dir, "option_verdicts.md"), "A: true | concrete evidence 1\nB: false | concrete evidence 2\nC: false | concrete evidence 3\nD: false | concrete evidence 4\n")
    for (let i = 0; i < 4; i++) ctx.hooks.tool["execute.after"]({ sessionID: "S_T2", tool: "write", result: { content: "ok" } })
    const evFollowMulti = {
      sessionID: "S_T2",
      messages: [
        { role: "user", content: "<conversation-checkpoint>\nEarlier MCQ2.\n</conversation-checkpoint>" },
        { id: "msg_t4_multi", role: "user", content: "Looking at Figure 4, which statements about the mutant are correct?" },
      ],
    }
    ctx.hooks.session.context(evFollowMulti)
    assert.ok(JSON.stringify(evFollowMulti.messages).includes("every statement that holds"),
      "P1-5: Follow-up multi-select turn after retired MCQ MUST still receive MULTI_SELECT_NOTE"); checks++
    assert.ok(!JSON.stringify(evFollowMulti.messages).includes("All 4 options are shown") && !JSON.stringify(evFollowMulti.messages).includes(VERIFY_READY_TAG),
      "P1 #4: Retired MCQ follow-up MUST NOT re-inject old reveal or [verify-ready]"); checks++

    // P0-2: budget-guard stripping tools (`tools: {}`) BEFORE verdicts complete forces immediate reveal (never blind lock!)
    const evLock = { sessionID: "S_LOCK", tools: {}, messages: [{ id: "msg_lock", role: "user", content: natEn }, { role: "user", content: "[budget] HARD LOCK: Tools are now removed. Output ONLY the final answer." }] }
    ctx.hooks.session.context(evLock)
    const lockTxt = JSON.stringify(evLock.messages)
    assert.ok(lockTxt.includes("All options:") && lockTxt.includes("Protein localizes to mitochondria") && lockTxt.includes("selection instruction is now shown"),
      "P0-2: Empty tools / budget HARD LOCK MUST immediately reveal all options & selection polarity"); checks++

    // P0-1 Turn-1 with tight budget-guard synthetic `[budget]` push still arms & masks MCQ
    const evT1Budget = {
      sessionID: "S_T1B",
      messages: [
        { id: "msg_t1b", role: "user", content: natCn },
        { role: "user", content: "[budget] Notice: time pressure elevated." },
      ],
    }
    ctx.hooks.session.context(evT1Budget)
    assert.ok(evT1Budget.messages[0].content.includes("Options shown so far (1 of 4)") && !evT1Budget.messages[0].content.includes("B. 定位在线粒体"),
      "P0-1: Turn-1 MCQ with trailing synthetic [budget] user message MUST still arm & mask B-D"); checks++

    // P1-4: Concurrent S_C1 and S_C2 — S_C1 writing verdict A does NOT auto-advance S_C2 on unrelated `ls`
    const evC1 = { sessionID: "S_C1", messages: [{ id: "m_c1", role: "user", content: natCn }] }
    const evC2 = { sessionID: "S_C2", messages: [{ id: "m_c2", role: "user", content: natEn }] }
    ctx.hooks.session.context(evC1)
    ctx.hooks.session.context(evC2)
    ctx.hooks.tool["execute.before"]({ sessionID: "S_C2", tool: "shell", command: "ls" })
    writeFileSync(join(dir, "option_verdicts.md"), "A: true | from S_C1 only\n")
    ctx.hooks.tool["execute.before"]({ sessionID: "S_C2", tool: "shell", command: "ls" })
    const rC2Ls = { sessionID: "S_C2", tool: "shell", command: "ls", result: { content: "fig1.png" } }
    ctx.hooks.tool["execute.after"](rC2Ls)
    assert.ok(!getResultText(rC2Ls).includes("Next option (B"),
      "P1-4: Concurrent S_C2 running `ls` MUST NOT auto-advance from S_C1's option_verdicts.md"); checks++

    // Round-3 real dual-plugin (budget-guard -> seq-options) sync checks using real FINALIZE_NOTICE / LOCK_NOTICE
    const bgMod = await import("../plugins/budget-guard/index.js")
    assert.ok(bgMod.FINALIZE_NOTICE && bgMod.LOCK_NOTICE, "budget-guard MUST export FINALIZE_NOTICE & LOCK_NOTICE"); checks++
    // M0: Real FINALIZE_NOTICE in tool result triggers immediate budget-sync reveal (never blind finalization)
    const evFinReal = {
      sessionID: "S_FIN_REAL",
      messages: [
        { id: "m_fin_real", role: "user", content: natEn },
        toolTurn(`ok\n\n${bgMod.FINALIZE_NOTICE}`),
      ],
    }
    ctx.hooks.session.context(evFinReal)
    const finRealTxt = JSON.stringify(evFinReal.messages)
    assert.ok(finRealTxt.includes("All options:") && finRealTxt.includes("Protein localizes to mitochondria"),
      "Round-3 P0: real budget-guard FINALIZE_NOTICE MUST immediately trigger budget-sync reveal"); checks++

    // M2c: Turn-2+ user message with in-place appended `\n[budget] FINALIZE_NOTICE` MUST NOT swallow notice into Option D
    //      and MUST NOT re-arm or leak raw on Call+1!
    const evT2Fin = {
      sessionID: "S_T2_FIN",
      messages: [
        { id: "m_t2f_1", role: "user", content: "Warmup turn 1" },
        { role: "assistant", content: "Warmup done" },
        { role: "user", content: `${natEn}\n${bgMod.FINALIZE_NOTICE}` },
      ],
    }
    ctx.hooks.session.context(evT2Fin)
    const t2FinTxt = JSON.stringify(evT2Fin.messages)
    assert.ok(t2FinTxt.includes("All options:") && t2FinTxt.includes("selection instruction is now shown"),
      "Round-3 P1 #1: Turn-2 MCQ with in-place appended FINALIZE_NOTICE MUST reveal immediately without erasing notice"); checks++
    // Next call with clean un-appended Turn-2 message MUST NOT re-arm or leak raw while blinding ask
    const evT2FinNext = {
      sessionID: "S_T2_FIN",
      messages: [
        { id: "m_t2f_1", role: "user", content: "Warmup turn 1" },
        { role: "assistant", content: "Warmup done" },
        { role: "user", content: natEn },
        toolTurn("echo check"),
      ],
    }
    ctx.hooks.session.context(evT2FinNext)
    assert.ok(evT2FinNext.messages[2].content.includes("Options shown so far (1 of 4)") && JSON.stringify(evT2FinNext.messages).includes("All options:"),
      "Round-3 P1 #1: Next call after in-place FINALIZE_NOTICE MUST preserve mcqMsgKey & keep reveal consistent"); checks++

    // M10: Child verifier calls charged to parent sessionCalls so [verify-ready] stays synced with budget-guard
    const ctxSync = makeMockCtx({ inactiveRemindAtCall: 0, multiSelectNote: true, conversationSeqOptions: true, revealAllAt: 0.99 }, dir)
    await seqOptions.setup(ctxSync)
    for (let i = 0; i < 30; i++) {
      ctxSync.hooks.session.context({ sessionID: "S_SYNC", messages: [{ id: "m_sy1", role: "user", content: "Warmup research turn 1." }] })
    }
    ctxSync.hooks.tool["execute.before"]({ sessionID: "S_SYNC", tool: "subagent" })
    for (let i = 0; i < 14; i++) {
      ctxSync.hooks.session.context({ sessionID: "V_SYNC", agent: "verifier", messages: [{ role: "user", content: "audit turn 1" }] })
    }
    ctxSync.hooks.tool["execute.after"]({ sessionID: "S_SYNC", tool: "subagent", result: { content: "done" } })
    for (let i = 0; i < 6; i++) {
      ctxSync.hooks.session.context({
        sessionID: "S_SYNC",
        messages: [
          { id: "m_sy1", role: "user", content: "Warmup research turn 1." },
          { role: "assistant", content: "Done." },
          { id: "m_sy2", role: "user", content: natEn },
        ],
      })
    }
    writeFileSync(join(dir, "option_verdicts.md"), "A: true | ok evidence 1\nB: false | ok evidence 2\nC: false | ok evidence 3\nD: false | ok evidence 4\n")
    for (let i = 0; i < 3; i++) ctxSync.hooks.tool["execute.after"]({ sessionID: "S_SYNC", tool: "write", result: { content: "ok" } })
    const rSync = { sessionID: "S_SYNC", tool: "write", result: { content: "ok" } }
    ctxSync.hooks.tool["execute.after"](rSync)
    assert.ok(getResultText(rSync).includes("All 4 options are shown") && !getResultText(rSync).includes(VERIFY_READY_TAG),
      "Round-3 P1 #2: Parent charged with 14 verifier calls (30+14+1+6=51 > 49) MUST suppress [verify-ready] to match budget-guard"); checks++

    // P2 #1: Conversation-mode verifyReadyMaxCalls capped at 49 (aligned with budget-guard +1 title call -> deny@51)
    const ctx50 = makeMockCtx({ inactiveRemindAtCall: 0, multiSelectNote: true, conversationSeqOptions: true, revealAllAt: 0.99 }, dir)
    await seqOptions.setup(ctx50)
    for (let i = 0; i < 50; i++) {
      ctx50.hooks.session.context({ sessionID: "S_50", messages: [{ id: "m_50", role: "user", content: natEn }] })
    }
    writeFileSync(join(dir, "option_verdicts.md"), "A: true | ok evidence 1\nB: false | ok evidence 2\nC: false | ok evidence 3\nD: false | ok evidence 4\n")
    for (let i = 0; i < 3; i++) ctx50.hooks.tool["execute.after"]({ sessionID: "S_50", tool: "write", result: { content: "ok" } })
    const r50 = { sessionID: "S_50", tool: "write", result: { content: "ok" } }
    ctx50.hooks.tool["execute.after"](r50)
    assert.ok(getResultText(r50).includes("All 4 options are shown") && !getResultText(r50).includes(VERIFY_READY_TAG),
      "Conversation-mode reveal at call 50 MUST NOT emit [verify-ready] (+1 title call hits budget-guard deny@51)"); checks++

    // Round-4 P1: Multimodal Turn-2 MCQ array content + budget-guard in-place append (`\n\n[budget]...`)
    // MUST strip trailing synthetic notice cleanly so `mcqMsgKey` and `mcqMaskedKey` stay identical on Call 56!
    const ctxMmBg = makeMockCtx({ inactiveRemindAtCall: 0, multiSelectNote: true, conversationSeqOptions: true, revealAllAt: 0.99 }, dir)
    await seqOptions.setup(ctxMmBg)
    const imgObj = { type: "image", image: "data:image/png;base64,iVBORw0KGgo=" }
    const evMm55 = {
      sessionID: "S_MM_BG",
      tools: { shell: {} },
      messages: [
        { role: "user", content: "Turn 1 warmup." },
        { role: "assistant", content: "Done." },
        { role: "user", content: [imgObj, { type: "text", text: natEn }, { type: "text", text: `\n${FINALIZE_NOTICE}` }] },
      ],
    }
    ctxMmBg.hooks.session.context(evMm55)
    assert.deepEqual(evMm55.messages[2].content[0], imgObj, "Multimodal Turn-2 image part preserved on FINALIZE_NOTICE"); checks++
    assert.ok(JSON.stringify(evMm55.messages).includes("All options:") && JSON.stringify(evMm55.messages).includes("Protein localizes to mitochondria"),
      "Multimodal Turn-2 array content with FINALIZE_NOTICE triggers budget-sync reveal"); checks++
    assert.ok(evMm55.messages[2].content[2].text.includes(FINALIZE_NOTICE), "FINALIZE_NOTICE part preserved intact"); checks++
    // Call 56: fresh unmasked multimodal history (without [budget] part) MUST match same MCQ key and NOT falsely retire!
    const evMm56 = {
      sessionID: "S_MM_BG",
      tools: { shell: {} },
      messages: [
        { role: "user", content: "Turn 1 warmup." },
        { role: "assistant", content: "Done." },
        { role: "user", content: [imgObj, { type: "text", text: natEn }] },
        { role: "assistant", content: "Checking..." },
        toolTurn("ok"),
      ],
    }
    ctxMmBg.hooks.session.context(evMm56)
    assert.ok(evMm56.messages[2].content[1].text.includes("Options shown so far (1 of 4)") && !evMm56.messages[2].content[1].text.includes("Protein localizes to mitochondria"),
      "Multimodal Turn-2 Call 56 stays on SAME MCQ key (zero false retirement from \\n\\n[budget] key drift)"); checks++

    // Round-4: hasWorkspaceFiguresInDir recognizes figures inside images/ subdirectory (T07-T10 layout)
    const figSubDir = mkdtempSync(join(tmpdir(), "bio-harness-figsub-"))
    try {
      mkdirSync(join(figSubDir, "images"), { recursive: true })
      writeFileSync(join(figSubDir, "images", "panel.png"), "fake")
      assert.equal(hasWorkspaceFiguresInDir(figSubDir), true, "hasWorkspaceFiguresInDir MUST detect images/*.png"); checks++
    } finally {
      rmSync(figSubDir, { recursive: true, force: true })
    }

    // P1 #5: Eval mode (BIOAGENT_SEQ_OPTIONS=1) with missing solver-prompt.txt stays silent (bio21 parity)
    process.env.BIOAGENT_SEQ_OPTIONS = "1"
    const emptyDir = mkdtempSync(join(tmpdir(), "bio-harness-eval-fb-"))
    try {
      const ctxEvalFb = makeMockCtx({ inactiveRemindAtCall: 0, multiSelectNote: true, undeclaredCountNote: false, conversationSeqOptions: true }, emptyDir)
      await seqOptions.setup(ctxEvalFb)
      const evFb = { sessionID: "S_FB", messages: [{ role: "user", content: natCn }] }
      ctxEvalFb.hooks.session.context(evFb)
      assert.equal(evFb.messages[0].content, natCn, "BIOAGENT_SEQ_OPTIONS=1 fallback without solver-prompt.txt MUST NOT arm conversation-seq"); checks++
    } finally {
      rmSync(emptyDir, { recursive: true, force: true })
    }
    delete process.env.BIOAGENT_SEQ_OPTIONS

    // Kill-switch BIOAGENT_CONV_SEQ_OPTIONS=0 disables conversation-mode sequential masking
    process.env.BIOAGENT_CONV_SEQ_OPTIONS = "0"
    const ctxOff = makeMockCtx({ inactiveRemindAtCall: 0, multiSelectNote: true, undeclaredCountNote: false, conversationSeqOptions: true }, dir)
    await seqOptions.setup(ctxOff)
    const evOff = { sessionID: "S_OFF", messages: [{ role: "user", content: natCn }, toolTurn("ok")] }
    ctxOff.hooks.session.context(evOff)
    assert.equal(evOff.messages[0].content, natCn, "BIOAGENT_CONV_SEQ_OPTIONS=0 MUST leave prompt unmasked"); checks++
  } finally {
    if (origSeq === undefined) delete process.env.BIOAGENT_SEQ_OPTIONS
    else process.env.BIOAGENT_SEQ_OPTIONS = origSeq
    if (origConv === undefined) delete process.env.BIOAGENT_CONV_SEQ_OPTIONS
    else process.env.BIOAGENT_CONV_SEQ_OPTIONS = origConv
    rmSync(dir, { recursive: true, force: true })
  }
  return `${checks} assertions passed`
}

const suites = [
  ["Suite 1: budget-guard Non-Sequential (subDeny@51, fin@55, subLock@56, hardLock@62)", testBudgetGuardNonSequential],
  ["Suite 2: budget-guard Sequential (subAllow@58, subDeny@59, fin@61, subLock@61, hardLock@63)", testBudgetGuardSequential],
  ["Suite 3: budget-guard Measured-Stall Replay (338s -> post_stall_wall)", testBudgetGuardMeasuredStall],
  ["Suite 4: budget-guard Post-Subagent No False Stall (sawSubagentSinceLastPrimary)", testBudgetGuardPostSubagentNoFalseStall],
  ["Suite 5: seq-options (inactiveRemindAtCall=0, montage handoff, 3-layer isolation)", testSeqOptions],
  ["Suite 6: Hygiene, Portable opencode.json & variant.json Schema", testHygieneAndConfig],
  ["Suite 7: selection rule measured on the ten shipped prompts", testSelectionRuleOnRealCases],
  ["Suite 8: the one variable that can carry the search credential", testSearchCredentialPath],
  ["Suite 9: bio26 native conversation-mode sequential review (conversationSeqOptions + R1/R2/R3/R4)", testConversationSeqOptions],
]

let failed = 0
for (const [name, fn] of suites) {
  try {
    const detail = await fn()
    console.log(`[PASS] ${name} -> ${detail}`)
  } catch (err) {
    failed += 1
    console.error(`[FAIL] ${name} -> ${err.stack || err}`)
  }
}
console.log(`\nSummary: ${suites.length - failed}/${suites.length} suites passed`)
process.exit(failed ? 1 : 0)

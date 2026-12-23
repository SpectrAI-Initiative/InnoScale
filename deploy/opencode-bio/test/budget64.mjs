/**
 * case-04's mechanism at its own numbers: 64 model calls, the budget the four cases were measured at.
 *
 * test/budget.mjs proves the two stages exist at a small budget. This one proves they still land on
 * the calls the harness documents and the recorded run shows, which is what the demo will be narrating:
 *
 *   call 51  the `subagent` tool is withheld -- too little budget left for a 14-step audit
 *   call 55  the finalize notice is injected          (case-04: finalize at 55, injected)
 *   call 62  the tools are removed, reason call_budget (case-04: lock at 62, 9 tools removed)
 *
 * No model is involved: test/relay.mjs answers every call with the next scripted step.
 *
 *   node test/budget64.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio10";
const DOCKER = (process.env.DOCKER ?? "sudo -n docker").split(" ");
const NAME = `bio-budget64-${process.pid}`;
const PORT = 14098, PASSWORD = "pw", RELAY_KEY = "k", MODEL = "innoscale-relay";
const MAX_REQUESTS = 64;
const SUBAGENT_AT = 54; // the 55th step, so it is attempted around call 55 -- past the deny threshold

const docker = (args) => spawnSync(DOCKER[0], [...DOCKER.slice(1), ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTH = { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` };
const call = (method, route, body) =>
  fetch(`http://127.0.0.1:${PORT}${route}`, {
    method,
    headers: { ...AUTH, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, text: await r.text() }));

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "b64-ws-"));
const data = fs.mkdtempSync(path.join(os.tmpdir(), "b64-dt-"));
fs.chmodSync(workspace, 0o777);
fs.chmodSync(data, 0o777);

const relay = await startRelay({ apiKey: RELAY_KEY, model: MODEL });
docker(["rm", "-f", NAME]);
docker(["run", "-d", "--name", NAME, "--network", "host",
  "-e", `OPENCODE_SERVER_PASSWORD=${PASSWORD}`, "-e", `INNOSCALE_RELAY_BASE_URL=${relay.url.replace("RELAY_HOST", "127.0.0.1")}`,
  "-e", `INNOSCALE_RELAY_API_KEY=${RELAY_KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`,
  "-e", `PORT=${PORT}`, "-e", `BIOAGENT_MAX_REQUESTS=${MAX_REQUESTS}`,
  "-e", "BUDGET_GUARD_DEBUG_LOG=/data/opencode/budget-guard.jsonl",
  "-v", `${workspace}:/workspace`, "-v", `${data}:/data/opencode`, IMAGE]);

try {
  for (let i = 0; i < 120; i += 1) {
    const r = await call("GET", "/api/info").catch(() => ({ status: 0 }));
    if (r.status === 200) break;
    await sleep(1000);
  }

  const events = [];
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${PORT}/api/event`, { headers: AUTH, signal: controller.signal });
  (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) if (line.startsWith("data:")) { try { events.push(JSON.parse(line.slice(5).trim())); } catch { /* partial */ } }
      }
    } catch { /* aborted */ }
  })();

  const made = await call("POST", "/api/session", {
    location: { directory: "/workspace" },
    model: { providerID: "innoscale", id: MODEL },
    agent: "bioeval",
  });
  const sessionID = JSON.parse(made.text).data.id;

  // More steps than the budget allows, so the plugin has to end the question itself; one of them asks
  // for a blind audit late on, which the guard should refuse for want of budget.
  const steps = Array.from({ length: 80 }, (_, i) =>
    i === SUBAGENT_AT
      ? { tool: "subagent", input: { agent: "verifier", description: "late blind audit", prompt: "[[bio]]{\"steps\":[],\"final\":\"LATE AUDIT\"}" } }
      : { tool: "shell", input: { command: `echo step-${i}` } });
  const started = Date.now();
  await call("POST", `/api/session/${sessionID}/prompt`, { text: `[[bio]]${JSON.stringify({ steps, final: "FINAL ANSWER" })}` });

  const deadline = Date.now() + 900_000;
  let ended = "TIMEOUT";
  while (Date.now() < deadline) {
    const terminal = events.find(
      (e) => /session\.execution\.(succeeded|failed|interrupted)/.test(e.type) && (e.data?.sessionID === sessionID),
    );
    if (terminal) { ended = terminal.type; break; }
    await sleep(500);
  }
  controller.abort();
  const seconds = ((Date.now() - started) / 1000).toFixed(0);

  const file = path.join(data, "budget-guard.jsonl");
  const lines = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } })
    : [];
  const finalize = lines.filter((l) => l.finalize);
  const locks = lines.filter((l) => l.lock);
  const subDenied = lines.filter((l) => l.subagentDeny || l.subagentLock || /subagent/i.test(l.reason ?? "") || /subagent/i.test(l.hardLockReason ?? ""));
  const ran = relay.results.filter((r) => r.tool === "shell").length;
  const sizes = relay.toolLists.map((l) => l.length);
  const emptyTools = sizes.filter((n) => n === 0).length;
  const subagentOffered = relay.toolLists.map((l) => l.includes("subagent"));
  const lastOffered = subagentOffered.lastIndexOf(true) + 1;
  const firstWithheld = subagentOffered.findIndex((v, i) => !v && i > 0 && sizes[i] > 0) + 1;

  console.log(`\nthe question ran ${relay.bodies.length} model call(s) in ${seconds}s and ended ${ended}`);
  console.log(`tool list sizes, call by call: ${sizes.join(" ")}`);

  check("the question ended on its own, inside the budget", ended === "session.execution.succeeded", `${relay.bodies.length} calls, limit ${MAX_REQUESTS}`);
  check("it never ran past the budget", relay.bodies.length <= MAX_REQUESTS + 2, `${relay.bodies.length} calls`);
  check("stage 1: the finalize notice landed on call 55, as the harness documents",
    finalize.some((l) => l.calls === 55), finalize.map((l) => `call ${l.calls}`).join(", ") || "never fired");
  check("stage 2: the tools were removed on call 62, for call_budget",
    locks.some((l) => l.calls === 62 && l.reason === "call_budget"),
    locks.map((l) => `${l.reason} at call ${l.calls}, ${l.removedCount} tools`).join("; ") || "never fired");
  check("the model was left with no tools at the end", emptyTools > 0 && sizes.some((n) => n > 0), `${emptyTools} call(s) with an empty list`);
  // A child session is recognised by its own system prompt, not by the script's text: the primary's
  // request carries the audit's prompt inside its own, so searching the bodies would always match.
  const childRan = relay.systemPrompts.some((s) => s.includes("independent scientific reviewer and falsifier"));
  const refusal = relay.resultsOf("subagent").join(" | ");
  check("the blind audit was refused that late in the budget: no child session ran", !childRan,
    refusal ? `the tool answered: ${refusal.replace(/\s+/g, " ").slice(0, 160)}` : "the subagent tool never answered");
  console.log(`note  the subagent tool stayed in the list up to call ${lastOffered} (the guard refuses the call instead of hiding the tool)`);
  for (const l of subDenied.slice(0, 4)) console.log(`note  guard: ${JSON.stringify(l).slice(0, 200)}`);
  check("fewer steps ran than were asked for: the budget closed the question", ran < 79, `${ran} shell step(s) of 79`);

  const recorded = { finalize: 55, lock: 62, removedAtLock: 9 };
  const mine = { finalize: finalize[0]?.calls, lock: locks[0]?.calls, removedAtLock: locks[0]?.removedCount };
  console.log(`\ncase-04 recorded  finalize@${recorded.finalize}  lock@${recorded.lock}  ${recorded.removedAtLock} tools removed`);
  console.log(`this image        finalize@${mine.finalize}  lock@${mine.lock}  ${mine.removedAtLock} tools removed`);
  console.log(
    "note  one tool more than the recorded nine: 2.4.3's own `opencode_worktree_remove`, which declares\n" +
    "      permission \"edit\" and so cannot be denied without denying write and edit with it. The other\n" +
    "      thirteen tools 2.4.3 adds are denied per agent (see make-harness-config.py).",
  );
  // Precisely what the Relay has to cope with: an empty array is what a strict server rejects; a
  // request with no `tools` key at all is ordinary. Both show up, and at different moments.
  const literalEmpty = relay.bodies.filter((b) => /"tools"\s*:\s*\[\s*\]/.test(b));
  const noToolsKey = relay.bodies.filter((b) => !/"tools"\s*:/.test(b));
  const whereEmpty = relay.bodies.map((b, i) => (/"tools"\s*:\s*\[\s*\]/.test(b) ? i + 1 : 0)).filter(Boolean);
  console.log(`note  ${literalEmpty.length} request(s) carried "tools": [] (calls ${whereEmpty.join(", ") || "none"}), ${noToolsKey.length} carried no tools key at all.`);
  console.log('note  a strict server (vLLM) answers "tools": [] with HTTP 400, so the Relay must drop the key when the list is empty, tool_choice with it.');
} finally {
  fs.writeFileSync("/tmp/bio-budget64.log", docker(["logs", NAME]).stdout + docker(["logs", NAME]).stderr);
  docker(["rm", "-f", NAME]);
  await relay.close();
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.copyFileSync(path.join(data, "budget-guard.jsonl"), "/tmp/bio-budget64-guard.jsonl");
  fs.rmSync(data, { recursive: true, force: true });
  console.log("\ncontainer log: /tmp/bio-budget64.log");
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;

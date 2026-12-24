/**
 * Does budget-guard still bring a question to a close the way case-04 shows it?
 *
 * Case 4 is the budget demonstration: at call 55 the plugin injects its finalize notice, and at call
 * 62 it takes the tools away so the answer is written before the hard limit. Running that at 64 calls
 * takes an hour, so this runs the same mechanism at BIOAGENT_MAX_REQUESTS=8 and watches for the two
 * stages. It also records something the demo must know: when the tools are removed, the runtime sends
 * chat requests whose `tools` is an empty list, and some inference servers answer those with HTTP 400.
 *
 *     node test/budget.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio10";
const DOCKER = (process.env.DOCKER ?? "sudo -n docker").split(" ");
const NAME = `bio-budget-test-${process.pid}`;
const PORT = 14097, PASSWORD = "pw", RELAY_KEY = "k", MODEL = "innoscale-relay";
const MAX_REQUESTS = 8;

const docker = (args) => spawnSync(DOCKER[0], [...DOCKER.slice(1), ...args], { encoding: "utf8" });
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

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "budget-ws-"));
const data = fs.mkdtempSync(path.join(os.tmpdir(), "budget-dt-"));
fs.chmodSync(workspace, 0o777);
fs.chmodSync(data, 0o777);

const relay = await startRelay({ apiKey: RELAY_KEY, model: MODEL });
const url = relay.url.replace("RELAY_HOST", "127.0.0.1");
docker(["rm", "-f", NAME]);
docker(["run", "-d", "--name", NAME, "--network", "host",
  "-e", `OPENCODE_SERVER_PASSWORD=${PASSWORD}`, "-e", `INNOSCALE_RELAY_BASE_URL=${url}`,
  "-e", `INNOSCALE_RELAY_API_KEY=${RELAY_KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`,
  "-e", `PORT=${PORT}`, "-e", `BIOAGENT_MAX_REQUESTS=${MAX_REQUESTS}`,
  "-e", "BUDGET_GUARD_DEBUG_LOG=/data/opencode/budget-guard.jsonl",
  "-v", `${workspace}:/workspace`, "-v", `${data}:/data/opencode`, IMAGE]);

try {
  for (let i = 0; i < 90; i += 1) {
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
        for (const line of lines) if (line.startsWith("data:")) { try { events.push(JSON.parse(line.slice(5).trim())); } catch { /* a truncated or non-JSON data: line; the next read finishes it */ } }
      }
    } catch { /* the stream ends when the container goes; nothing left to read */ }
  })();

  const made = await call("POST", "/api/session", {
    location: { directory: "/workspace" },
    model: { providerID: "innoscale", id: MODEL },
    agent: "bioeval",
  });
  const sessionID = JSON.parse(made.text).data.id;
  // More steps than the budget allows, so the plugin has to end the question itself.
  const steps = Array.from({ length: 12 }, (_, i) => ({ tool: "shell", input: { command: `echo step-${i}` } }));
  await call("POST", `/api/session/${sessionID}/prompt`, {
    text: `[[bio]]${JSON.stringify({ steps, final: "FINAL ANSWER" })}`,
  });
  const deadline = Date.now() + 300_000;
  let ended = "TIMEOUT";
  while (Date.now() < deadline) {
    const terminal = events.find(
      (e) => /session.execution.(succeeded|failed|interrupted)/.test(e.type) && JSON.stringify(e).includes(sessionID),
    );
    if (terminal) { ended = terminal.type; break; }
    await sleep(500);
  }
  controller.abort();

  const lines = fs.existsSync(path.join(data, "budget-guard.jsonl"))
    ? fs.readFileSync(path.join(data, "budget-guard.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const finalize = lines.filter((l) => l.finalize);
  const locks = lines.filter((l) => l.lock);
  const ran = relay.results.filter((r) => r.tool === "shell").length;
  const emptyTools = relay.rawTools.filter((t) => Array.isArray(t) && t.length === 0).length;
  const sizes = relay.toolLists.map((l) => l.length);

  check("the turn ended on its own, without hitting the hard step limit", ended === "session.execution.succeeded", ended);
  check("fewer steps ran than were asked for: the budget closed the question", ran < steps.length, `${ran} of ${steps.length}`);
  check("stage 1 fired: a finalize notice was injected", finalize.length > 0, `${finalize.length} notice(s)`);
  check("stage 2 fired: the tools were removed", locks.length > 0,
    locks.length ? `${locks[0].reason}, ${locks[0].removedCount} tools removed at call ${locks[0].calls}` : "none");
  check("the tool list really went empty for the model", sizes.includes(0) && sizes.some((n) => n > 0), sizes.join(","));
  // Not a pass or a fail: a fact the demo's relay has to be ready for.
  console.log(
    `note  ${emptyTools} chat request(s) carried "tools": []. ` +
    "vLLM and some other OpenAI-compatible servers answer those with HTTP 400; the relay in front of " +
    "the model must drop an empty tools list (and tool_choice with it). See resource/bio-harness/README.md.",
  );
} finally {
  fs.writeFileSync("/tmp/bio-budget-test.log", docker(["logs", NAME]).stdout + docker(["logs", NAME]).stderr);
  docker(["rm", "-f", NAME]);
  await relay.close();
  console.log("\ncontainer log: /tmp/bio-budget-test.log");
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;

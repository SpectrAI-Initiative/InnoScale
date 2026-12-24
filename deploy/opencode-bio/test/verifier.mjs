/**
 * Verify that `subagent` (blind `verifier`) runs SYNCHRONOUSLY in v2.4.3-bio14+:
 *   1. The primary blocks until the 20-second verifier finishes and receives the verifier's final
 *      ledger INLINE in the `subagent` tool result (matching the 2.1.4 harness contract).
 *   2. The primary emits EXACTLY ONE `session.execution.succeeded` (never a premature succeeded while
 *      verifier is still running, and never a duplicate `<background-result>` wake).
 *   3. Parent-child lineage (`parentID`) is preserved on the verifier session for platform metrics.
 *   4. The verifier shares the primary's single `budget-guard` episode (0 restarts).
 *   5. A bounded timeout cleanly interrupts a stuck verifier and returns fallback guidance.
 *
 *   node test/verifier.mjs [image]
 */
import { spawnSync } from "node:child_process";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio14";
const PORT = 14500;
const PW = "pw", KEY = "k", MODEL = "innoscale-relay";
const AUTH = { authorization: `Basic ${Buffer.from(`opencode:${PW}`).toString("base64")}` };
const DOCKER = (process.env.DOCKER ?? (process.platform === "win32" ? "docker" : "sudo -n docker")).split(" ");
const d = (a) => spawnSync(DOCKER[0], [...DOCKER.slice(1), ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (m, r, b) =>
  fetch(`http://127.0.0.1:${PORT}${r}`, {
    method: m,
    headers: { ...AUTH, ...(b ? { "content-type": "application/json" } : {}) },
    body: b ? JSON.stringify(b) : undefined,
  }).then(async (x) => ({ s: x.status, t: await x.text() }));

const LEDGER = "VERIFIER LEDGER: the product verifies; no defect found";
const VERIFIER = `[[bio]]{"steps":[{"tool":"shell","input":{"command":"sleep 15; echo FROM_VERIFIER_TOOL"}}],"final":"${LEDGER}"}`;
const PRIMARY = `[[bio]]${JSON.stringify({
  steps: [{ tool: "subagent", input: { agent: "verifier", description: "blind audit of the answer", prompt: VERIFIER } }],
  final: "PRIMARY FINAL ANSWER AFTER INLINE AUDIT",
})}`;

let failures = 0;
const ok = (s) => console.log(`  ok    ${s}`);
const bad = (s) => { failures += 1; console.log(`  FAIL  ${s}`); };

const name = `bio-verifier-${process.pid}`;
const relay = await startRelay({ apiKey: KEY, model: MODEL });
const relayHost = process.platform === "win32" ? "host.docker.internal" : "127.0.0.1";
const netArgs = process.platform === "win32"
  ? ["-p", `${PORT}:${PORT}`, "--add-host=host.docker.internal:host-gateway"]
  : ["--network", "host"];

d(["rm", "-f", name]);
const run = d(["run", "-d", "--name", name, ...netArgs,
  "-e", `OPENCODE_SERVER_PASSWORD=${PW}`,
  "-e", `INNOSCALE_RELAY_BASE_URL=${relay.url.replace("RELAY_HOST", relayHost)}`,
  "-e", `INNOSCALE_RELAY_API_KEY=${KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`, "-e", `PORT=${PORT}`,
  "-e", "BUDGET_GUARD_DEBUG_LOG=/data/opencode/budget-guard.jsonl",
  "-e", "BIOAGENT_SUBAGENT_TIMEOUT_S=25",
  IMAGE]);
if (run.status !== 0) throw new Error(`docker run: ${run.stderr}`);

for (let i = 0; i < 120; i += 1) {
  const r = await call("GET", "/api/info").catch(() => ({ s: 0 }));
  if (r.s === 200) break;
  await sleep(1000);
}

const events = [];
const ctl = new AbortController();
const es = await fetch(`http://127.0.0.1:${PORT}/api/event`, { headers: AUTH, signal: ctl.signal });
(async () => {
  const rd = es.body.getReader(), dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const ls = buf.split("\n");
      buf = ls.pop() ?? "";
      for (const l of ls) if (l.startsWith("data:")) { try { events.push({ at: Date.now(), e: JSON.parse(l.slice(5).trim()) }); } catch { /* a truncated or non-JSON data: line; the next read finishes it */ } }
    }
  } catch { /* the stream ends when the container goes; nothing left to read */ }
})();

const sessionOf = (e) => e.data?.sessionID ?? e.data?.info?.sessionID ?? e.data?.info?.id;
const terminal = (sid) => events.filter(({ e }) => /session\.execution\.(succeeded|failed|interrupted)/.test(e.type) && sessionOf(e) === sid);

try {
  const made = await call("POST", "/api/session", { location: { directory: "/workspace" }, model: { providerID: "innoscale", id: MODEL } });
  if (made.s !== 200) throw new Error(`session ${made.s}: ${made.t.slice(0, 300)}`);
  const sid = JSON.parse(made.t).data.id;

  const t0 = Date.now();
  const posted = await call("POST", `/api/session/${sid}/prompt`, { text: PRIMARY });
  if (posted.s !== 200) bad(`the prompt route answered ${posted.s}: ${posted.t.slice(0, 200)}`);

  const until = Date.now() + 90_000;
  while (Date.now() < until && terminal(sid).length < 1) await sleep(500);
  const tDone = Date.now();
  await sleep(5000); // ensure no spurious second wake arrives

  const ends = terminal(sid);
  const sessions = JSON.parse((await call("GET", "/api/session")).t).data ?? [];
  const child = sessions.find((s) => s.parentID === sid && s.agent === "verifier");

  console.log(`\n1. primary terminal events: ${ends.map((x) => `${x.e.type.replace("session.execution.", "")}@+${((x.at - t0) / 1000).toFixed(1)}s`).join(", ") || "none"}`);
  if (ends.length === 1 && ends[0].e.type === "session.execution.succeeded") ok("primary emitted exactly one session.execution.succeeded");
  else bad(`expected 1 succeeded event, got ${ends.length}: ${ends.map((x) => x.e.type).join(", ")}`);

  if (tDone - t0 >= 14_000) ok(`subagent blocked synchronously for ${((tDone - t0) / 1000).toFixed(1)}s until the 15s verifier finished`);
  else bad(`primary finished after only ${((tDone - t0) / 1000).toFixed(1)}s -- subagent did not block`);

  const answer = relay.resultsOf("subagent").join("\n");
  if (answer.includes(LEDGER)) ok("verifier's conclusion was returned inline in the subagent tool result");
  else bad(`subagent tool result lacked ledger: ${answer.slice(0, 200)}`);

  if (!relay.bodies.some((b) => b.includes("<background-result"))) ok("no spurious <background-result> async re-wake occurred");
  else bad("unexpected <background-result> wake detected");

  if (child) ok(`parent-child lineage preserved (child=${child.id}, parentID=${child.parentID})`);
  else bad("child verifier session with parentID lineage not found");

  const ran = relay.results.some((r) => r.tool === "shell" && /FROM_VERIFIER_TOOL/.test(r.content ?? ""));
  if (ran) ok("the audit really ran its own tool");
  else bad("the audit never ran its own tool");

  const rawBudget = d(["exec", name, "cat", "/data/opencode/budget-guard.jsonl"]).stdout;
  const lines = rawBudget.trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const restarts = lines.filter((l) => l.episode === "start" || l.event === "episode.start");
  const asSubagent = lines.filter((l) => l.subagent === true);
  if (restarts.length <= 1 && asSubagent.length > 0) ok(`budget-guard kept primary + verifier in one episode (${asSubagent.length} subagent decisions, ${restarts.length} restarts)`);
  else bad(`budget-guard episode mismatch: asSubagent=${asSubagent.length}, restarts=${restarts.length}`);

  // Timeout fallback check
  const made2 = await call("POST", "/api/session", { location: { directory: "/workspace" }, model: { providerID: "innoscale", id: MODEL } });
  const sid2 = JSON.parse(made2.t).data.id;
  const SLOW = `[[bio]]{"steps":[{"tool":"shell","input":{"command":"sleep 45; echo TOO_LATE"}}],"final":"NEVER"}`;
  await call("POST", `/api/session/${sid2}/prompt`, {
    text: `[[bio]]${JSON.stringify({ steps: [{ tool: "subagent", input: { agent: "verifier", description: "timeout audit", prompt: SLOW } }], final: "FALLBACK_COMMITTED" })}`,
  });
  const dl2 = Date.now() + 60_000;
  while (Date.now() < dl2 && terminal(sid2).length < 1) await sleep(500);
  const sub2 = relay.resultsOf("subagent").at(-1) ?? "";
  if (/timeout/i.test(sub2) && /not complete/i.test(sub2)) ok("timeout cleanly interrupted verifier and returned fallback guidance");
  else bad(`timeout fallback missing: ${sub2.slice(0, 200)}`);
} catch (error) {
  failures += 1;
  console.error(`verifier test: ${error.stack ?? error.message}`);
} finally {
  ctl.abort();
  d(["rm", "-f", name]);
  await relay.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nsynchronous verifier passed all checks");
process.exit(failures ? 1 : 0);

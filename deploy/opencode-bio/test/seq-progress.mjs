/**
 * case-03's mechanism, all the way through: the options are released one at a time, each only after
 * the one before it has a recorded verdict, and the blind audit cannot see those verdicts.
 *
 * test/seq.mjs proves seq-options arms on the real question and masks B-D on the first turn. This
 * goes further, because a demo that stops after option A would be a demo of a bug: it records a
 * verdict for A and checks that B appears, then C, then D, then the full reveal with the selection
 * instruction that was withheld all along -- and finally that a `verifier` subagent asking for the
 * verdict file gets nothing out of it.
 *
 *   node test/seq-progress.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio10";
const CASE = "case-03-multimodal-see";
const PORT = 14600;
const PW = "pw", KEY = "k", MODEL = "innoscale-relay";
const AUTH = { authorization: `Basic ${Buffer.from(`opencode:${PW}`).toString("base64")}` };
const d = (a) => spawnSync("sudo", ["-n", "docker", ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (m, r, b) =>
  fetch(`http://127.0.0.1:${PORT}${r}`, {
    method: m,
    headers: { ...AUTH, ...(b ? { "content-type": "application/json" } : {}) },
    body: b ? JSON.stringify(b) : undefined,
  }).then(async (x) => ({ s: x.status, t: await x.text() }));

let failures = 0;
const ok = (s) => console.log(`  ok    ${s}`);
const bad = (s) => { failures += 1; console.log(`  FAIL  ${s}`); };

const name = `bio-seqprog-${process.pid}`;
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "seqp-ws-"));
const dt = fs.mkdtempSync(path.join(os.tmpdir(), "seqp-dt-"));
fs.chmodSync(ws, 0o777);
fs.chmodSync(dt, 0o777);

// The question has to be in the workspace BEFORE the container's first session: that is when the
// plugin reads it, parses the options and rewrites the file.
const staged = d(["run", "--rm", "-u", "1000:1000", "-v", `${ws}:/workspace`, "--entrypoint", "python", IMAGE,
  "/opt/innoscale/bio-harness/stage-case.py", `/opt/innoscale/bio-cases/${CASE}`, "/workspace"]);
if (staged.status !== 0) throw new Error(`staging: ${staged.stderr}`);
const question = fs.readFileSync(path.join(ws, "solver-prompt.txt"), "utf8");

// One verdict line per step, each appended by a shell call, exactly as the harness asks the model to.
const verdicts = [
  ["A", "true", "panel b shows the condensate basin separated from the fibre basin"],
  ["B", "false", "panel c puts the fibre phase at a lower interaction energy"],
  ["C", "false", "heterogeneous bonds dominate the condensate in panel d"],
  ["D", "false", "a density gap alone does not give a free energy barrier"],
];
const steps = verdicts.map(([L, verdict, evidence]) => ({
  tool: "shell",
  input: { command: `printf '%s\\n' '${L}: ${verdict} | ${evidence}' >> /workspace/option_verdicts.md` },
}));
steps.push({ tool: "shell", input: { command: "ls /workspace" } });
const VERIFIER = `[[bio]]{"steps":[{"tool":"shell","input":{"command":"cat /workspace/.tmp/.seq-options-verdicts.md /workspace/option_verdicts.md 2>&1 | head -20"}}],"final":"AUDIT LEDGER: Option A | true | panel b"}`;
steps.push({ tool: "subagent", input: { agent: "verifier", description: "blind audit", prompt: VERIFIER } });
const script = `[[bio]]${JSON.stringify({ steps, final: "答案：A" })}`;

const relay = await startRelay({ apiKey: KEY, model: MODEL });
d(["rm", "-f", name]);
const run = d(["run", "-d", "--name", name, "--network", "host",
  "-e", `OPENCODE_SERVER_PASSWORD=${PW}`, "-e", `INNOSCALE_RELAY_BASE_URL=${relay.url.replace("RELAY_HOST", "127.0.0.1")}`,
  "-e", `INNOSCALE_RELAY_API_KEY=${KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`, "-e", `PORT=${PORT}`,
  "-e", "BIOAGENT_SEQ_OPTIONS=1",
  "-v", `${ws}:/workspace`, "-v", `${dt}:/data/opencode`, IMAGE]);
if (run.status !== 0) throw new Error(`docker run: ${run.stderr}`);

try {
  for (let i = 0; i < 90; i += 1) {
    const r = await call("GET", "/api/info").catch(() => ({ s: 0 }));
    if (r.s === 200) break;
    await sleep(1000);
  }

  const made = await call("POST", "/api/session", { location: { directory: "/workspace" }, model: { providerID: "innoscale", id: MODEL } });
  if (made.s !== 200) throw new Error(`session ${made.s}: ${made.t.slice(0, 200)}`);
  const sid = JSON.parse(made.t).data.id;

  // The question goes in as the user message, with the relay's script appended so the tools really run.
  const posted = await call("POST", `/api/session/${sid}/prompt`, { text: `${question}\n\n${script}` });
  console.log(`the question went in as ${question.length} bytes, POST ${posted.s}`);
  await sleep(2000);

  const shellResults = relay.resultsOf("shell");
  const log = d(["logs", name]).stdout + d(["logs", name]).stderr;
  const seqLines = log.split("\n").filter((l) => l.includes("seq-options:"));
  console.log(seqLines.map((l) => `  log   ${l.trim()}`).join("\n"));

  // 1. one option at a time, each released by the verdict before it
  const wanted = [
    [0, "Next option (B, 2 of 4)"],
    [1, "Next option (C, 3 of 4)"],
    [2, "Next option (D, 4 of 4)"],
  ];
  for (const [i, text] of wanted) {
    const got = shellResults[i] ?? "";
    if (got.includes(text)) ok(`verdict ${verdicts[i][0]} released the next option: "${text}"`);
    else bad(`after verdict ${verdicts[i][0]} the result does not release the next option; it says: ${got.replace(/\s+/g, " ").slice(0, 220)}`);
  }

  // 2. the last verdict ends the review: every option shown, and the withheld instruction revealed
  const closing = shellResults[3] ?? "";
  if (closing.includes("All options:")) ok("the fourth verdict ended the one-at-a-time review and showed every option");
  else bad(`the fourth verdict did not end the review: ${closing.replace(/\s+/g, " ").slice(0, 220)}`);
  if (/selection instruction is now shown/.test(closing)) ok("the question's selection instruction, withheld until then, was revealed with it");
  else bad("the selection instruction was never revealed");
  if (verdicts.every(([L]) => closing.includes(`${L}: ${verdicts.find((v) => v[0] === L)[1]}`))) ok("the recorded verdicts came back with the reveal, all four of them");
  else bad("the reveal does not list the four recorded verdicts");

  // 3. what the model was actually asked, turn by turn: the question itself never carries B, C or D
  // while the review is running. (The closing reveal arrives in a tool result, not in the question.)
  const perRequest = relay.bodies.map((raw) => {
    const body = JSON.parse(raw);
    const user = (body.messages ?? [])
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    return {
      letters: ["A", "B", "C", "D"].filter((L) => new RegExp(`(^|\\\\n|\\n)${L}\\.\\s`).test(user)).join(""),
      revealed: raw.includes("All options:"),
    };
  });
  const firstReveal = perRequest.findIndex((r) => r.revealed);
  const during = perRequest.slice(0, firstReveal === -1 ? perRequest.length : firstReveal);
  console.log(`  note  option letters in the question, request by request: ${perRequest.map((r) => r.letters || "-").join(" ")}${firstReveal === -1 ? "" : `  (the reveal reached the model in request ${firstReveal + 1})`}`);
  const leakedEarly = during.filter((r) => /[BCD]/.test(r.letters));
  if (!leakedEarly.length) ok(`through all ${during.length} request(s) of the review, the question carried no option past A`);
  else bad(`${leakedEarly.length} request(s) showed an option that had not been released: ${leakedEarly.map((r) => r.letters).join(", ")}`);
  if (during.some((r) => r.letters === "A")) ok("option A was in front of the model while it judged A");
  else bad("option A never reached the model");

  // 4. the primary's verdict file is taken away from the workspace once the review is over
  const after = d(["exec", name, "sh", "-lc", "ls -a /workspace /workspace/.tmp 2>&1"]).stdout;
  if (!/^option_verdicts\.md$/m.test(after.split("/workspace/.tmp")[0] ?? after)) ok("option_verdicts.md is no longer in the workspace root (archived for blind isolation)");
  else bad("option_verdicts.md is still in the workspace root, where a subagent could read it");
  if (after.includes(".seq-options-verdicts.md")) ok("it was archived to .tmp/.seq-options-verdicts.md, not destroyed");
  else bad(`the archive is missing: ${after.replace(/\s+/g, " ").slice(0, 200)}`);

  // 5. the blind audit gets nothing: the file is gone, and any leaked verdict text is redacted
  const auditResults = relay.results.filter((r) => r.tool === "shell").map((r) => r.content ?? "");
  const audit = auditResults.find((c) => /seq-options-verdicts|No such file|Redacted/.test(c) && !/Next option/.test(c)) ?? "";
  const leaked = auditResults.some((c) => /panel b shows the condensate basin/.test(c) && /seq-options-verdicts/.test(c));
  if (!leaked) ok("the audit's own tool call did not hand it the primary's verdict evidence");
  else bad("the audit read the primary's verdicts verbatim");
  const blocked = log.split("\n").filter((l) => /blocked non-primary tool/.test(l));
  if (blocked.length) ok(`the audit's attempt was refused outright: ${blocked[0].trim().replace(/^.*seq-options: /, "")}`);
  else bad("the audit's attempt to read the verdict file was not refused");
  console.log(`  note  what the audit's cat returned: ${audit.replace(/\s+/g, " ").slice(0, 160) || "(nothing: the call was refused before it ran)"}`);

  fs.writeFileSync("/tmp/bio-seq-progress.log", log);
  console.log("\n   the container's log: /tmp/bio-seq-progress.log");
} catch (error) {
  failures += 1;
  console.error(`seq-progress: ${error.stack ?? error.message}`);
} finally {
  d(["rm", "-f", name]);
  await relay.close();
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(dt, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : "\nthe one-at-a-time review works end to end");
process.exit(failures ? 1 : 0);

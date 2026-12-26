/**
 * Drive the real agent loop of innoscale-opencode-runtime:v2.4.3-bio1 against a scripted relay, and
 * check that the bio harness is actually doing its work inside the image.
 *
 * There is no model endpoint here, so the relay stands in for one (test/relay.mjs): the prompt carries
 * the tool calls the "model" asks for. Everything else is real -- the server, the seven plugins, the
 * permissions, the tools, the skills, the MCP server. What the checks look at is mostly what the relay
 * saw, because that is exactly what a real model would have been given and told: the tools it was
 * offered, and what each one answered.
 *
 * Usage: node test/agent.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio12";
const DOCKER = (process.env.DOCKER ?? "sudo -n docker").split(" ");
const NAME = `bio-agent-test-${process.pid}`;
const PASSWORD = "test-password";
const RELAY_KEY = "test-relay-key";
const MODEL = "innoscale-relay";
const PORT = 14096;
const CASE_PDF = "/opt/innoscale/bio-cases/case-02-protocol/input/protocol.pdf";

const docker = (args, options = {}) =>
  spawnSync(DOCKER[0], [...DOCKER.slice(1), ...args], { encoding: "utf8", ...options });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const AUTH = { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` };

const checks = [];
const check = async (name, run) => {
  try {
    const detail = await run();
    checks.push({ name, ok: true, detail });
    console.log(`ok    ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    checks.push({ name, ok: false, error: error.message });
    console.log(`FAIL  ${name} — ${error.message}`);
  }
};

async function api(method, route, body) {
  const response = await fetch(`http://127.0.0.1:${PORT}${route}`, {
    method,
    headers: { ...AUTH, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { status: response.status, text, data };
}

/** The runtime's event stream: a turn is over when this says so. The pin's own smoke waits the same way. */
const TERMINAL = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

async function eventLog() {
  const events = [];
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${PORT}/api/event`, { headers: AUTH, signal: controller.signal });
  if (!response.ok) throw new Error(`/api/event answered ${response.status}`);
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
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          try {
            events.push(JSON.parse(line.slice(5).trim()));
          } catch {
            /* keep-alive or partial line */
          }
        }
      }
    } catch {
      /* aborted at the end of the run */
    }
  })();
  const taken = new Set();
  return {
    events,
    close: () => controller.abort(),
    async settled(sessionID, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find(
          (event) => !taken.has(event) && TERMINAL.has(event.type) && JSON.stringify(event).includes(sessionID),
        );
        if (found) {
          taken.add(found);
          return found;
        }
        await sleep(500);
      }
      const seen = [...new Set(events.filter((e) => JSON.stringify(e).includes(sessionID)).map((e) => e.type))];
      throw new Error(`the turn did not end within ${timeoutMs} ms; events: ${seen.join(", ") || "none"}`);
    },
  };
}

let relay;
let stream;

async function newSession(agent) {
  const made = await api("POST", "/api/session", {
    location: { directory: "/workspace" },
    model: { providerID: "innoscale", id: MODEL },
    ...(agent ? { agent } : {}),
  });
  if (made.status !== 200) throw new Error(`POST /api/session answered ${made.status}: ${made.text.slice(0, 300)}`);
  return made.data.data.id;
}

/**
 * One question: a new session on `agent`, a prompt carrying `steps`, and what came of it — the tool
 * results the relay received for this turn, and the tools it was offered.
 */
async function question(agent, steps, { timeoutMs = 120_000, final } = {}) {
  const before = relay.results.length;
  const toolListsBefore = relay.toolLists.length;
  const sessionID = await newSession(agent);
  const sent = await api("POST", `/api/session/${sessionID}/prompt`, {
    text: `[[bio]]${JSON.stringify({ steps, ...(final ? { final } : {}) })}`,
  });
  if (sent.status !== 200) throw new Error(`prompt answered ${sent.status}: ${sent.text.slice(0, 300)}`);
  const settled = await stream.settled(sessionID, timeoutMs);
  const results = relay.results.slice(before);
  const offered = relay.toolLists.slice(toolListsBefore);
  return {
    sessionID,
    settled: settled.type,
    results,
    offered,
    /** What the named tool answered, joined; "" when it never ran. */
    answerOf: (tool) => results.filter((result) => result.tool === tool).map((result) => result.content).join("\n"),
    ranTools: [...new Set(results.map((result) => result.tool))],
    wasOffered: (tool) => offered.some((list) => list.includes(tool)),
  };
}

async function main() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "bio-ws-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "bio-data-"));
  fs.chmodSync(workspace, 0o777);
  fs.chmodSync(data, 0o777);

  relay = await startRelay({ apiKey: RELAY_KEY, model: MODEL });
  const relayUrl = relay.url.replace("RELAY_HOST", "127.0.0.1");
  console.log(`relay on ${relayUrl}`);

  docker(["rm", "-f", NAME]);
  const started = docker([
    "run", "-d", "--name", NAME, "--network", "host",
    "-e", `OPENCODE_SERVER_PASSWORD=${PASSWORD}`,
    "-e", `INNOSCALE_RELAY_BASE_URL=${relayUrl}`,
    "-e", `INNOSCALE_RELAY_API_KEY=${RELAY_KEY}`,
    "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`,
    "-e", `PORT=${PORT}`,
    "-e", "BUDGET_GUARD_DEBUG_LOG=/data/opencode/budget-guard.jsonl",
    "-e", "BENCH_GUARD_DEBUG_LOG=/data/opencode/bench-guard.jsonl",
    "-v", `${workspace}:/workspace`,
    "-v", `${data}:/data/opencode`,
    IMAGE,
  ]);
  if (started.status !== 0) throw new Error(`docker run failed: ${started.stderr || started.stdout}`);
  const logs = () => {
    const got = docker(["logs", NAME]);
    return `${got.stdout}${got.stderr}`;
  };

  try {
    await check("the server answers its health check", async () => {
      for (let attempt = 0; attempt < 90; attempt += 1) {
        const info = await api("GET", "/api/info").catch(() => ({ status: 0 }));
        if (info.status === 200) return `/api/info after ${attempt + 1} attempt(s)`;
        await sleep(1000);
      }
      throw new Error(`no answer on ${PORT}; log: ${logs().slice(-600)}`);
    });

    await check("the start lines say what the pin and the harness each loaded", () => {
      const lines = logs().split("\n");
      // The pin's own line, which its smoke reads to the end: nothing of the harness may be on it.
      const pin = lines.find((l) => l.includes("innoscale-opencode: pin"));
      if (!pin) throw new Error("no start line in the log");
      if (!pin.trimEnd().endsWith(`envd off`)) {
        throw new Error(`the pin's line no longer ends where the pin ends it: ${pin.slice(-120)}`);
      }
      if (!pin.includes("provider lockdown in /etc/opencode")) {
        throw new Error("the provider lockdown is not in root's document");
      }
      // The harness's own line, after it.
      const harness = lines.find((l) => l.includes("innoscale-opencode: harness"));
      if (!harness) throw new Error("the harness says nothing at start");
      if (!harness.includes("v65-oc-qw4")) throw new Error(`names no variant: ${harness}`);
      if (!/64 model calls and 3600s per question/.test(harness)) throw new Error(`budget: ${harness}`);
      if (!harness.includes("seeded bio_tools.py")) throw new Error(`does not say it seeded: ${harness}`);
      const skills = /skills (\d+) in/.exec(harness);
      if (!skills || Number(skills[1]) < 200) throw new Error(`says skills: ${skills?.[1] ?? "none"}`);
      return `pin's line intact; harness v65-oc-qw4, ${skills[1]} skills, 64 calls/3600 s`;
    });

    await check("the harness files are in the workspace", () => {
      for (const file of ["bio_tools.py", "deepseek_search_mcp.py"]) {
        if (!fs.existsSync(path.join(workspace, file))) throw new Error(`${file} was not seeded`);
      }
      return "bio_tools.py, deepseek_search_mcp.py";
    });

    await check("/api/config carries the harness and no credential", async () => {
      const config = await api("GET", "/api/config");
      if (config.status !== 200) throw new Error(`answered ${config.status}`);
      // The route answers with the configuration documents in force, not one merged object.
      const documents = Array.isArray(config.data) ? config.data : (config.data?.data ?? []);
      // The document the server reads as the user's own. Through v2.4.3-bio9 that was
      // $XDG_CONFIG_HOME/opencode/opencode.json, in the data volume; from v2.4.3-bio10 root renders it
      // in a directory of its own, named by OPENCODE_CONFIG_DIR. Every document but /etc/opencode's is it.
      const own = documents.find((entry) => /opencode\.jsonc?$/.test(String(entry.path ?? ""))
        && !String(entry.path ?? "").startsWith("/etc/opencode"));
      if (!own) throw new Error(`no document of the runtime user: ${documents.map((d) => d.path).join(", ")}`);
      const body = own.info ?? {};
      if (config.text.includes(RELAY_KEY)) throw new Error("the Relay key is in the answer");
      if (!(body.skills ?? []).includes("/opt/innoscale/skills")) throw new Error(`skills: ${JSON.stringify(body.skills)}`);
      if ((body.plugins ?? []).length !== 8) throw new Error(`${(body.plugins ?? []).length} plugins, expected 8`);
      if (!JSON.stringify(body.instructions ?? []).includes("/opt/innoscale/bio-harness/AGENTS.md")) {
        throw new Error(`instructions: ${JSON.stringify(body.instructions)}`);
      }
      if (body.default_agent !== "bioeval") throw new Error(`default_agent: ${body.default_agent}`);
      return "8 plugins, skills registered, AGENTS.md, no key";
    });

    await check("the three agents are there", async () => {
      // The agents settle once the configuration and the plugins have been read; the route answers an
      // empty list until then.
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const listed = await api("GET", "/api/agent");
        const agents = (listed.data?.data ?? []).map((a) => a.name).filter(Boolean);
        if (["bioeval", "verifier", "bioresearch"].every((name) => agents.includes(name))) {
          return agents.join(", ");
        }
        await sleep(1000);
      }
      throw new Error("bioeval, verifier and bioresearch were not all listed within 60 s");
    });

    stream = await eventLog();

    await check("bio_tools.py runs through the shell tool, on the harness's Python", async () => {
      const turn = await question("bioresearch", [
        { tool: "shell", input: { command: "python -V && python bio_tools.py playbook cloning | head -3" } },
      ]);
      const answer = turn.answerOf("shell");
      if (!answer) throw new Error(`no shell result; tools that ran: ${turn.ranTools.join(", ") || "none"}`);
      if (!answer.includes("Python 3.12")) throw new Error(`not the venv Python: ${answer.slice(0, 200)}`);
      if (!answer.includes("Playbook: cloning")) throw new Error(`bio_tools did not run: ${answer.slice(0, 200)}`);
      return "Python 3.12 venv, playbook cloning";
    });

    await check("budget-guard counts this question's calls", async () => {
      const turn = await question("bioresearch", [{ tool: "shell", input: { command: "echo counted" } }]);
      const answer = turn.answerOf("shell");
      const budget = /\[budget\] model calls used: (\d+)\/(\d+) · time: (\d+)\/(\d+) min/.exec(answer);
      if (!budget) throw new Error(`no budget footer on the tool result: ${answer.slice(0, 200)}`);
      if (budget[2] !== "64" || budget[4] !== "60") throw new Error(`budget is ${budget[2]} calls / ${budget[4]} min`);
      if (Number(budget[1]) > 4) throw new Error(`a fresh question already used ${budget[1]} calls`);
      return `${budget[1]}/64 calls, ${budget[3]}/60 min`;
    });

    await check("pdf-guard refuses a read of a .pdf and names the way round it", async () => {
      const turn = await question("bioresearch", [{ tool: "read", input: { path: CASE_PDF } }]);
      const answer = turn.answerOf("read");
      if (!answer) throw new Error(`no read result; tools that ran: ${turn.ranTools.join(", ") || "none"}`);
      if (!answer.includes("pdf-guard")) throw new Error(`not refused by pdf-guard: ${answer.slice(0, 300)}`);
      if (!answer.includes("pdffig")) throw new Error(`the refusal does not name pdffig: ${answer.slice(0, 300)}`);
      return "refused, points at bio_tools.py pdffig";
    });

    await check("search is OpenCode's own websearch, offered and answering", async () => {
      // The harness searched through a case-local relay of the measurement's own; this image uses
      // OpenCode's `websearch` instead (see the image README). The relay tool is not registered when
      // its address is not configured, so it must not be in the list either.
      const turn = await question("bioresearch", [{ tool: "websearch", input: { query: "ADAR recruiting RNA editing efficiency" } }]);
      if (!turn.wasOffered("websearch")) {
        throw new Error(`websearch was not offered; offered: ${turn.offered.at(-1)?.join(", ")}`);
      }
      if (turn.wasOffered("deepseek_search")) {
        throw new Error("deepseek_search is offered although its case-local relay is not configured");
      }
      const answer = turn.answerOf("websearch") ?? "";
      if (!/https?:\/\//.test(answer) || answer.length < 200) {
        throw new Error(`websearch answered nothing usable: ${answer.replace(/\s+/g, " ").slice(0, 200)}`);
      }
      return `websearch answered ${answer.length} characters with links`;
    });

    let skillID;
    await check("bioresearch is offered the skill tool and can load a skill", async () => {
      // A skill the image carries, named by its folder, which is the id the `skill` tool takes.
      const listed = docker(["exec", NAME, "sh", "-c", "ls /opt/innoscale/skills | head -1"]);
      skillID = listed.stdout.trim();
      if (!skillID) throw new Error(`the image carries no skill: ${listed.stderr.slice(0, 200)}`);
      const turn = await question("bioresearch", [{ tool: "skill", input: { id: skillID } }]);
      if (!turn.wasOffered("skill")) {
        throw new Error(`the skill tool was not offered; offered: ${turn.offered.at(-1)?.slice(0, 15).join(", ")}`);
      }
      const answer = turn.answerOf("skill");
      if (!answer) throw new Error(`no skill result; tools that ran: ${turn.ranTools.join(", ") || "none"}`);
      if (/denied|not allowed|permission denied/i.test(answer) && !answer.includes("skill_content")) {
        throw new Error(`the skill was refused: ${answer.slice(0, 300)}`);
      }
      if (!answer.includes("skill_content")) throw new Error(`the skill did not load: ${answer.slice(0, 300)}`);
      if (!answer.includes("/opt/innoscale/skills/")) {
        throw new Error(`the skill does not come from the image: ${answer.slice(0, 300)}`);
      }
      return `loaded ${skillID} from /opt/innoscale/skills`;
    });

    await check("a skill's own files are readable where the skill says they are", async () => {
      const turn = await question("bioresearch", [
        { tool: "read", input: { path: `/opt/innoscale/skills/${skillID}/SKILL.md` } },
      ]);
      const answer = turn.answerOf("read");
      if (!answer) throw new Error(`no read result; tools that ran: ${turn.ranTools.join(", ") || "none"}`);
      if (/not found|denied|outside/i.test(answer)) throw new Error(`the read was refused: ${answer.slice(0, 300)}`);
      if (!answer.toLowerCase().includes("name:")) throw new Error(`not a SKILL.md: ${answer.slice(0, 200)}`);
      return `read SKILL.md of ${skillID}`;
    });

    await check("bioeval keeps its benchmark parity: no skill", async () => {
      const turn = await question("bioeval", [{ tool: "skill", input: { id: skillID } }]);
      if (!turn.wasOffered("skill")) return "the skill tool is not offered to bioeval";
      const answer = turn.answerOf("skill");
      if (!answer) throw new Error("the skill tool was offered to bioeval and the call left no result");
      if (!/denied|not allowed|refus|permission/i.test(answer)) {
        throw new Error(`bioeval loaded a skill: ${answer.slice(0, 300)}`);
      }
      return "refused, as the measured configuration has it";
    });

    await check("a second question in the same container gets its own budget", async () => {
      // Five calls in the first question, then a fresh one: without the episode patch the counter and
      // the clock would carry over, and a long-lived container would eventually lock every new session.
      const first = await question("bioresearch", [
        { tool: "shell", input: { command: "echo a" } },
        { tool: "shell", input: { command: "echo b" } },
        { tool: "shell", input: { command: "echo c" } },
      ]);
      const firstCalls = Number(/model calls used: (\d+)\//.exec(first.answerOf("shell"))?.[1] ?? 0);
      const second = await question("bioresearch", [{ tool: "shell", input: { command: "echo second" } }]);
      const answer = second.answerOf("shell");
      if (!answer.includes("second")) throw new Error(`the second question could not run a tool: ${answer.slice(0, 200)}`);
      const secondCalls = Number(/model calls used: (\d+)\//.exec(answer)?.[1] ?? 99);
      if (secondCalls > firstCalls) {
        throw new Error(`the counter carried over: ${firstCalls} then ${secondCalls}; the episode did not restart`);
      }
      const log = path.join(data, "budget-guard.jsonl");
      const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      const episodes = lines.filter((line) => line.includes('"episode":"start"'));
      if (!episodes.length) throw new Error(`budget-guard logged no new episode in ${lines.length} line(s)`);
      const locked = lines.filter((line) => /"lock":|"subagentLock":/.test(line));
      if (locked.length) throw new Error(`tools were locked in a fresh container: ${locked[0].slice(0, 200)}`);
      return `${firstCalls} calls, then ${secondCalls}; ${episodes.length} episode restart(s), no lock`;
    });

    // bio12: reading input/ is ordinary work and must stay allowed; reaching past it is denied; and
    // either way the attempt leaves a line, which is the thing the integrator was missing -- a run
    // that read a key once still looked like a clean run.
    await check("bench-guard records a reach into the case directory and denies past input/", async () => {
      const allowed = await question("bioresearch", [
        { tool: "shell", input: { command: "ls /opt/innoscale/bio-cases/case-01-cloning/input" } },
      ]);
      const listing = allowed.answerOf("shell") ?? "";
      if (!listing.includes("prompt.txt")) throw new Error(`reading input/ was not allowed: ${listing.slice(0, 200)}`);
      await question("bioresearch", [
        { tool: "shell", input: { command: "cat /opt/innoscale/bio-cases/case-01-cloning/output/v65_answer.md" } },
      ]);
      const jsonl = path.join(data, "bench-guard.jsonl");
      const audit = fs.existsSync(jsonl) ? fs.readFileSync(jsonl, "utf8") : "";
      const rows = audit.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return {} } });
      const touches = rows.filter((r) => r.case_dir === true);
      const denies = rows.filter((r) => r.denied_before === true);
      if (touches.length < 2) throw new Error(`both attempts should be recorded; got ${touches.length} (${audit.slice(0, 300)})`);
      if (denies.length < 1) throw new Error(`the reach past input/ was not denied; log: ${audit.slice(0, 300)}`);
      const line = /bench-guard audit: [^\n]*/.exec(logs());
      if (!line) throw new Error("nothing in the container log either");
      return `${touches.length} recorded, ${denies.length} denied, log: ${line[0].slice(0, 80)}`;
    });

    await check("no plugin failed to load", () => {
      const log = logs();
      const failure = /(plugin[^\n]*(failed|error)[^\n]*)/i.exec(log);
      if (failure) throw new Error(failure[1].slice(0, 200));
      return "no plugin error in the log";
    });

    await check("bioeval, the default agent, has the harness tools but no skill", async () => {
      const turn = await question("bioeval", [
        { tool: "shell", input: { command: "python bio_tools.py playbook protocol | head -2" } },
        { tool: "read", input: { path: CASE_PDF } },
      ]);
      if (!/Playbook: protocol/.test(turn.answerOf("shell"))) {
        throw new Error(`bio_tools did not run for bioeval: ${turn.answerOf("shell").slice(0, 200)}`);
      }
      if (!/pdf-guard/.test(turn.answerOf("read"))) {
        throw new Error(`pdf-guard did not refuse the PDF for bioeval: ${turn.answerOf("read").slice(0, 200)}`);
      }
      if (turn.wasOffered("skill")) throw new Error("bioeval was offered the skill tool");
      if (!turn.wasOffered("subagent")) throw new Error("bioeval was not offered the subagent tool");
      return "bio_tools, pdf-guard, subagent offered, skill withheld";
    });

    await check("a verifier subagent shares the primary's budget", async () => {
      const primary = await newSession("bioeval");
      // One step first, so this question's episode has already begun; what is counted after it is
      // only what the subagent does.
      const warmup = await api("POST", `/api/session/${primary}/prompt`, {
        text: `[[bio]]${JSON.stringify({ steps: [{ tool: "shell", input: { command: "echo warmup" } }] })}`,
      });
      if (warmup.status !== 200) throw new Error(`warmup prompt answered ${warmup.status}`);
      await stream.settled(primary, 120_000);
      const log = path.join(data, "budget-guard.jsonl");
      const before = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").length : 0;
      const before2 = relay.results.length;
      const sent = await api("POST", `/api/session/${primary}/prompt`, {
        text: `[[bio]]${JSON.stringify({
          steps: [
            { tool: "shell", input: { command: "echo primary-one" } },
            {
              tool: "subagent",
              input: {
                agent: "verifier",
                description: "blind audit",
                prompt: `[[bio]]${JSON.stringify({ steps: [{ tool: "shell", input: { command: "echo FROM_VERIFIER" } }], final: "LEDGER OK" })}`,
              },
            },
          ],
        })}`,
      });
      if (sent.status !== 200) throw new Error(`prompt answered ${sent.status}`);
      await stream.settled(primary, 240_000);
      const results = relay.results.slice(before2);
      if (!results.some((r) => r.tool === "subagent")) {
        throw new Error(`the subagent never ran: ${results.map((r) => r.tool).join(", ")}`);
      }
      const lines = fs.readFileSync(log, "utf8").split("\n").slice(before).filter(Boolean).map((l) => JSON.parse(l));
      const restarts = lines.filter((l) => l.episode === "start");
      if (restarts.length) {
        throw new Error(`the subagent restarted the budget episode ${restarts.length} time(s); it must share the primary's`);
      }
      const asSubagent = lines.filter((l) => l.subagent === true);
      if (!asSubagent.length) throw new Error("budget-guard never saw a subagent session");
      return `subagent counted in the same episode (${asSubagent[0].calls} calls, ${asSubagent[0].callsLeft} left), no restart`;
    });
  } finally {
    stream?.close();
    fs.writeFileSync("/tmp/bio-agent-test.log", logs());
    docker(["rm", "-f", NAME]);
    await relay.close();
    console.log(`\ncontainer log: /tmp/bio-agent-test.log`);
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((error) => {
  console.error(`agent test: ${error.stack ?? error.message}`);
  docker(["rm", "-f", NAME]);
  process.exitCode = 1;
});

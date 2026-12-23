/**
 * Which search tool the model is offered, and whether the prompt agrees with it.
 *
 * The harness names `deepseek_search`, an MCP server that speaks only to a case-local relay at
 * http://127.0.0.1:<port>/v1/tools. With one configured (DSH_SEARCH_BASE_URL + DSH_SEARCH_API_KEY,
 * which is how the four cases were measured) the model keeps that tool. Without one the tool cannot
 * work, so the entrypoint drops it and adds a note -- search-note.md -- telling the model to use
 * `websearch` wherever AGENTS.md says `deepseek_search`.
 *
 * Both documents the server reads are rendered from that one decision, and they are rendered in
 * different phases of the entrypoint: root's in /etc/opencode (which OpenCode reads after every other
 * document) in the run as root, the user's after the hand-off. Measured on v2.4.3-bio9, where the
 * decision was still made after the hand-off: a container with a case-local relay configured offered
 * `deepseek_search` and carried the note saying no tool of that name is offered -- 879 characters of
 * the measured system prompt contradicting the tool list, because root rendered the deciding document
 * with the default. v2.4.3-bio10 decides it at the top of the script. This suite fails on bio9.
 *
 *   node test/search-mode.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio10";
const PW = "pw", KEY = "k", MODEL = "innoscale-relay";
const AUTH = { authorization: `Basic ${Buffer.from(`opencode:${PW}`).toString("base64")}` };
const NOTE = "no tool of that name is offered to you";
const SHELL = '[[bio]]{"steps":[{"tool":"shell","input":{"command":"echo probe"}}],"final":"ok"}';
const d = (a) => spawnSync("sudo", ["-n", "docker", ...a], { encoding: "utf8", maxBuffer: 64 << 20 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (s) => console.log(`  ok    ${s}`);
const bad = (s) => { failures += 1; console.log(`  FAIL  ${s}`); };
const relay = await startRelay({ apiKey: KEY, model: MODEL });

async function run(label, port, extra) {
  const name = `bio-search-${process.pid}-${port}`;
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sm-ws-"));
  const dt = fs.mkdtempSync(path.join(os.tmpdir(), "sm-dt-"));
  fs.chmodSync(ws, 0o777); fs.chmodSync(dt, 0o777);
  d(["rm", "-f", name]);
  const started = d(["run", "-d", "--name", name, "--network", "host",
    "-e", `OPENCODE_SERVER_PASSWORD=${PW}`,
    "-e", `INNOSCALE_RELAY_BASE_URL=${relay.url.replace("RELAY_HOST", "127.0.0.1")}`,
    "-e", `INNOSCALE_RELAY_API_KEY=${KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`, "-e", `PORT=${port}`,
    ...extra, "-v", `${ws}:/workspace`, "-v", `${dt}:/data/opencode`, IMAGE]);
  if (started.status !== 0) throw new Error(`docker run: ${started.stderr}`);
  const call = (m, r, b) => fetch(`http://127.0.0.1:${port}${r}`, {
    method: m, headers: { ...AUTH, ...(b ? { "content-type": "application/json" } : {}) },
    body: b ? JSON.stringify(b) : undefined,
  }).then(async (x) => ({ s: x.status, t: await x.text() })).catch((e) => ({ s: 0, t: String(e) }));
  try {
    for (let i = 0; i < 120; i += 1) { const r = await call("GET", "/api/info"); if (r.s === 200) break; await sleep(1000); }
    await sleep(3000);
    const from = relay.bodies.length;
    const made = await call("POST", "/api/session", { location: { directory: "/workspace" }, model: { providerID: "innoscale", id: MODEL } });
    if (made.s !== 200) throw new Error(`session ${made.s}: ${made.t.slice(0, 160)}`);
    await call("POST", `/api/session/${JSON.parse(made.t).data.id}/prompt`, { text: SHELL });
    await sleep(5000);
    const systemOf = (b) => (b.messages ?? []).filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const solver = relay.bodies.slice(from).map((b) => JSON.parse(b)).filter((b) => systemOf(b).includes("solver-prompt.txt")).at(-1);
    if (!solver) throw new Error("no request carrying the harness's own system prompt reached the relay");
    const system = systemOf(solver);
    // Every document the server reads, as the server reads them: what the entrypoint rendered in each
    // phase has to say the same thing about the tool and the note.
    const paths = JSON.parse((await call("GET", "/api/config")).t).filter((x) => x.type === "document" && x.path).map((x) => x.path);
    const documents = [...new Set(paths)].map((p) => {
      const got = d(["exec", name, "python3", "-c",
        `import json; c = json.load(open(${JSON.stringify(p)}));` +
        "print(json.dumps({'mcp': sorted((c.get('mcp') or {}).get('servers', {}).keys()),"
        + " 'note': any('search-note' in i for i in (c.get('instructions') or [])),"
        // A document that says nothing about either is not disagreeing with anything: through
        // v2.4.3-bio7 root's document carried the provider lockdown alone, and the harness was in the
        // user's document only.
        + " 'silent': not c.get('instructions') and not (c.get('mcp') or {}).get('servers')}))"]);
      return { path: p, info: got.status === 0 ? JSON.parse(got.stdout) : null };
    });
    const log = d(["logs", name]);
    return {
      label,
      tools: (solver.tools ?? []).map((t) => t.function?.name).sort(),
      system: system.length,
      note: (system.match(new RegExp(NOTE, "g")) ?? []).length,
      documents,
      line: (log.stdout + log.stderr).split("\n").find((l) => l.includes("innoscale-opencode: harness")) ?? "",
    };
  } finally {
    d(["rm", "-f", name]);
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dt, { recursive: true, force: true });
  }
}

try {
  const deepseek = await run("a case-local search relay, as the four cases were measured", 14743,
    ["-e", "DSH_SEARCH_BASE_URL=http://127.0.0.1:18080/v1/tools", "-e", "DSH_SEARCH_API_KEY=sk-x"]);
  const web = await run("no search relay, as a demo runs", 14744, []);
  for (const got of [deepseek, web]) {
    const wants = got === deepseek;
    console.log(`\n${got.label}: ${got.tools.length} tools, ${got.system} chars of system prompt, the note ${got.note} time(s)`);
    for (const doc of got.documents) console.log(`  ${doc.path}: mcp ${JSON.stringify(doc.info?.mcp)}, carries the note ${doc.info?.note}${doc.info?.silent ? " (says nothing about either)" : ""}`);
    const has = got.tools.includes("deepseek_search");
    if (has === wants) ok(`deepseek_search is ${wants ? "offered" : "not offered"}`);
    else bad(`deepseek_search is ${has ? "offered" : "not offered"} and should be the other way`);
    if (got.note === (wants ? 0 : 1)) ok(`the prompt carries the note ${wants ? "not at all" : "once"}, which is what the tool list says`);
    else bad(`the prompt carries the note ${got.note} time(s) while deepseek_search is ${has ? "offered" : "not offered"}`);
    const speaking = got.documents.filter((doc) => doc.info && !doc.info.silent);
    const wrong = got.documents.filter((doc) => !doc.info)
      .concat(speaking.filter((doc) => doc.info.note !== !wants || doc.info.mcp.includes("deepseek") !== wants));
    if (wrong.length === 0) ok(`every document that says anything about it (${speaking.length} of ${got.documents.length}) was rendered from the same decision`);
    else bad(`${wrong.map((x) => x.path).join(", ")} disagrees with the rest about the tool or the note`);
    const says = wants ? /search deepseek_search \(the case-local relay/ : /search websearch via/;
    if (says.test(got.line)) ok("the start line says which search the model got");
    else bad(`the start line says: ${got.line.slice(-120) || "(no line)"}`);
  }
} catch (error) {
  bad(`the suite could not run: ${error.message}`);
} finally {
  await relay.close?.();
}

console.log(failures === 0 ? "\nthe tool list and the prompt agree in both modes"
                           : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

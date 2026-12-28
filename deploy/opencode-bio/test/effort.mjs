/**
 * INNOSCALE_RELAY_REASONING_EFFORT: the measured runs asked DeepSeek-V4.1-Flash for high reasoning
 * effort, in a 2.1.4 provider key that 2.4.3 has no equivalent for on an openai-compatible endpoint.
 * The image sends it as a request-body overlay instead, and `high` is its default, because that is
 * what the four cases were measured at. This checks that, and that `off` really sends nothing -- the
 * way out for a Relay that refuses the field.
 *
 *   node test/effort.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio10";
const PORT = 14950;
const PW = "pw", KEY = "k", MODEL = "innoscale-relay";
const AUTH = { authorization: `Basic ${Buffer.from(`opencode:${PW}`).toString("base64")}` };
const d = (a) => spawnSync("sudo", ["-n", "docker", ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (m, r, b) =>
  fetch(`http://127.0.0.1:${PORT}${r}`, { method: m, headers: { ...AUTH, ...(b ? { "content-type": "application/json" } : {}) }, body: b ? JSON.stringify(b) : undefined })
    .then(async (x) => ({ s: x.status, t: await x.text() }));

let failures = 0;
const ok = (s) => console.log(`ok   ${s}`);
const bad = (s) => { failures += 1; console.log(`FAIL ${s}`); };

/** One container, one question, and what the relay was sent. */
async function run(effort) {
  const name = `bio-effort-${process.pid}-${effort ?? "unset"}`;
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "eff-ws-"));
  fs.chmodSync(ws, 0o777);
  const relay = await startRelay({ apiKey: KEY, model: MODEL });
  d(["rm", "-f", name]);
  const started = d(["run", "-d", "--name", name, "--network", "host",
    "-e", `OPENCODE_SERVER_PASSWORD=${PW}`, "-e", `INNOSCALE_RELAY_BASE_URL=${relay.url.replace("RELAY_HOST", "127.0.0.1")}`,
    "-e", `INNOSCALE_RELAY_API_KEY=${KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`, "-e", `PORT=${PORT}`,
    ...(effort === undefined ? [] : ["-e", `INNOSCALE_RELAY_REASONING_EFFORT=${effort}`]),
    "-v", `${ws}:/workspace`, IMAGE]);
  if (started.status !== 0) throw new Error(`docker run: ${started.stderr}`);
  try {
    for (let i = 0; i < 120; i += 1) {
      const r = await call("GET", "/api/info").catch(() => ({ s: 0 }));
      if (r.s === 200) break;
      await sleep(1000);
    }
    const made = await call("POST", "/api/session", { location: { directory: "/workspace" }, model: { providerID: "innoscale", id: MODEL } });
    const sid = JSON.parse(made.t).data.id;
    await call("POST", `/api/session/${sid}/prompt`, { text: `[[bio]]{"steps":[{"tool":"shell","input":{"command":"echo probe"}}],"final":"done"}` });
    for (let i = 0; i < 60; i += 1) {
      if (relay.bodies.length >= 2) break;
      await sleep(1000);
    }
    await sleep(1500);
    const line = (d(["logs", name]).stdout + d(["logs", name]).stderr)
      .split("\n").find((l) => l.includes("innoscale-opencode: harness")) ?? "";
    // OpenCode asks for its own effort on the small-model calls it makes for session titles and
    // summaries (measured: `low`), whatever this image does. Only the question's own turns -- the
    // requests that carry the agent's tools -- are this knob's business.
    const turns = relay.bodies.filter((b, i) => (relay.toolLists[i] ?? []).length > 0);
    const others = relay.bodies.filter((b, i) => (relay.toolLists[i] ?? []).length === 0);
    const carried = turns.filter((b) => /"reasoning_effort"/.test(b));
    const byOpenCode = others.filter((b) => /"reasoning_effort"/.test(b));
    return {
      bodies: turns.length,
      carried: carried.length,
      sample: /"reasoning_effort"\s*:\s*"[^"]*"/.exec(carried[0] ?? "")?.[0] ?? "",
      opencodeOwn: /"reasoning_effort"\s*:\s*"[^"]*"/.exec(byOpenCode[0] ?? "")?.[0] ?? "",
      line,
    };
  } finally {
    d(["rm", "-f", name]);
    await relay.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

try {
  const dflt = await run(undefined);
  console.log(`unset: ${dflt.bodies} turn request(s), ${dflt.carried} with reasoning_effort ${dflt.sample}; on its own title call OpenCode sends ${dflt.opencodeOwn || "nothing"}`);
  console.log(`       start line says: …${dflt.line.slice(-40)}`);
  if (dflt.bodies > 0 && dflt.carried === dflt.bodies && dflt.sample.includes("high")) {
    ok("with nothing set, every turn asks for high effort: the figure the four cases were measured at");
  } else bad(`${dflt.carried} of ${dflt.bodies} turn(s) carried ${dflt.sample || "nothing"}`);
  if (dflt.opencodeOwn) {
    ok(`OpenCode itself already sends ${dflt.opencodeOwn} on its title call, so the Relay has to accept the field in any case`);
  } else console.log("note  OpenCode sent no reasoning_effort of its own here");
  if (/reasoning effort high/.test(dflt.line)) ok("and the start line says so");
  else bad("the start line does not report the effort");

  const off = await run("off");
  console.log(`off:   ${off.bodies} turn request(s), ${off.carried} with reasoning_effort`);
  console.log(`       start line says: …${off.line.slice(-40)}`);
  if (off.carried === 0) ok("set to off, nothing is added: the way out for a Relay that refuses the field");
  else bad(`off still sent ${off.sample}`);
  if (/reasoning effort off/.test(off.line)) ok("and the start line says off");
  else bad("the start line does not report that it is off");
} catch (error) {
  failures += 1;
  console.error(`effort: ${error.stack ?? error.message}`);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nthe reasoning-effort knob does what it says");
process.exit(failures ? 1 : 0);

/**
 * What the image actually offers the model, and the limits around it -- the things a demo notices only
 * when they are wrong:
 *
 *   1. which agents exist (the two upstream ones the harness disables must be gone);
 *   2. the whole tool list each agent is offered, against the tools the recorded runs used;
 *   3. the blind audit's own step cap: 14, as all three recorded audits show;
 *   4. case-03's figure really reaching the model as an image;
 *   5. what the literature search does when its credentials are not set -- it must fail readably;
 *   6. two cases staged into one workspace, one after the other.
 *
 *   node test/offer.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio10";
const PORT = 14700;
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

const VERIFIER_MARK = "independent scientific reviewer and falsifier";
// Everything the four recorded trajectories called, by tool name.
// What the four recorded trajectories called. Their `deepseek_search` is `websearch` here: the
// measurement had a case-local search relay, this image has OpenCode's own search (see the README).
const USED_BY_THE_CASES = ["shell", "read", "write", "webfetch", "subagent", "websearch"];
const MUST_NOT_BE_OFFERED = ["codesearch", "skill", "question"];

let failures = 0;
const ok = (s) => console.log(`  ok    ${s}`);
const bad = (s) => { failures += 1; console.log(`  FAIL  ${s}`); };

const name = `bio-offer-${process.pid}`;
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "off-ws-"));
const dt = fs.mkdtempSync(path.join(os.tmpdir(), "off-dt-"));
fs.chmodSync(ws, 0o777);
fs.chmodSync(dt, 0o777);

// 6. Two cases in one workspace, in the order a shared container would see them.
const stage = (c) => d(["run", "--rm", "-u", "1000:1000", "-v", `${ws}:/workspace`, "--entrypoint", "python", IMAGE,
  "/opt/innoscale/bio-harness/stage-case.py", `/opt/innoscale/bio-cases/${c}`, "/workspace"]);
for (const c of ["case-02-protocol", "case-03-multimodal-see"]) {
  const r = stage(c);
  if (r.status !== 0) throw new Error(`staging ${c}: ${r.stderr}`);
}
const inWorkspace = fs.readdirSync(ws).sort();
console.log(`the workspace after staging case-02 and then case-03: ${inWorkspace.join(", ")}`);

// BIO_CONFIG=<file> runs the image with that file as the harness fragment instead of the baked one.
// The entrypoint reads the fragment from the path INNOSCALE_BIO_CONFIG names, so a change to the
// configuration can be measured before it is built in.
const override = process.env.BIO_CONFIG;
const mount = [];
if (override) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "off-cfg-"));
  fs.chmodSync(dir, 0o755);
  fs.copyFileSync(override, path.join(dir, "harness-config.json"));
  fs.chmodSync(path.join(dir, "harness-config.json"), 0o644);
  mount.push("-v", `${dir}:/mnt/cfg:ro`, "-e", "INNOSCALE_BIO_CONFIG=/mnt/cfg/harness-config.json");
  console.log(`the harness fragment comes from ${override}`);
}

const relay = await startRelay({ apiKey: KEY, model: MODEL });
d(["rm", "-f", name]);
const run = d(["run", "-d", "--name", name, "--network", "host",
  "-e", `OPENCODE_SERVER_PASSWORD=${PW}`, "-e", `INNOSCALE_RELAY_BASE_URL=${relay.url.replace("RELAY_HOST", "127.0.0.1")}`,
  "-e", `INNOSCALE_RELAY_API_KEY=${KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`, "-e", `PORT=${PORT}`,
  ...mount,
  "-v", `${ws}:/workspace`, "-v", `${dt}:/data/opencode`, IMAGE]);
if (run.status !== 0) throw new Error(`docker run: ${run.stderr}`);

const toolsOf = (mark) => {
  for (let i = relay.systemPrompts.length - 1; i >= 0; i -= 1) {
    if (relay.systemPrompts[i].includes(mark)) return relay.toolLists[relay.systemPrompts.indexOf(relay.systemPrompts[i])] ?? [];
  }
  return [];
};

async function question(agent, script, ms = 180_000) {
  const made = await call("POST", "/api/session", { location: { directory: "/workspace" }, model: { providerID: "innoscale", id: MODEL }, ...(agent ? { agent } : {}) });
  if (made.s !== 200) throw new Error(`session ${made.s}: ${made.t.slice(0, 200)}`);
  const sid = JSON.parse(made.t).data.id;
  const before = relay.bodies.length;
  const posted = await call("POST", `/api/session/${sid}/prompt`, { text: script });
  if (posted.s !== 200) bad(`prompt on ${agent ?? "(default)"} answered ${posted.s}: ${posted.t.slice(0, 200)}`);
  await sleep(1500);
  return { sid, from: before };
}

try {
  for (let i = 0; i < 120; i += 1) {
    const r = await call("GET", "/api/info").catch(() => ({ s: 0 }));
    if (r.s === 200) break;
    await sleep(1000);
  }

  // 1. the agents
  let agents = [];
  for (let i = 0; i < 60; i += 1) {
    const listed = await call("GET", "/api/agent");
    agents = (JSON.parse(listed.t || "{}").data ?? []).map((a) => a.name).filter(Boolean);
    if (["bioeval", "verifier", "bioresearch"].every((n) => agents.includes(n))) break;
    await sleep(1000);
  }
  console.log(`\n1. agents: ${agents.join(", ")}`);
  if (["bioeval", "verifier", "bioresearch"].every((n) => agents.includes(n))) ok("the harness's three agents are there");
  else bad(`an agent is missing: ${agents.join(", ")}`);
  if (!agents.includes("general") && !agents.includes("explore")) ok("`disabled: true` took: upstream's general and explore agents are gone");
  else bad(`the harness disables general and explore, but they are listed: ${agents.join(", ")}`);

  // 2. the tool list each agent is offered
  await question("bioeval", `[[bio]]{"steps":[{"tool":"shell","input":{"command":"echo probe"}}],"final":"done"}`);
  const bioeval = relay.toolLists.at(-1) ?? [];
  const MEASURED = ["websearch", "edit", "glob", "grep", "read", "shell", "subagent", "webfetch", "write"];
  console.log(`\n2. bioeval is offered ${bioeval.length} tools: ${bioeval.join(" ")}`);
  const extra = bioeval.filter((t) => !MEASURED.includes(t));
  console.log(`   beyond the nine the recorded runs had: ${extra.join(" ") || "none"}`);
  for (const t of USED_BY_THE_CASES) {
    if (bioeval.includes(t)) ok(`bioeval has ${t}, which the recorded runs used`);
    else bad(`bioeval is NOT offered ${t}, and the recorded runs used it`);
  }
  for (const t of MUST_NOT_BE_OFFERED) {
    if (!bioeval.includes(t)) ok(`bioeval is not offered ${t} (denied, as the harness intends)`);
    else bad(`bioeval is offered ${t}, which the harness denies`);
  }

  // The demo driver may create a session without naming an agent. default_agent must then be bioeval,
  // or the question would be answered by an agent that was never measured.
  await question(undefined, `[[bio]]{"steps":[{"tool":"shell","input":{"command":"echo probe"}}],"final":"done"}`);
  const silent = relay.toolLists.at(-1) ?? [];
  const silentSystem = relay.systemPrompts.at(-1) ?? "";
  if (silentSystem.includes("You are a scientific research agent running in OpenCode")) {
    ok("a session that names no agent is bioeval's: default_agent took");
  } else bad("a session that names no agent is not bioeval's; the harness's system prompt is not in it");
  if (silent.length === bioeval.length) ok(`and it is offered the same ${silent.length} tools`);
  else bad(`it is offered ${silent.length} tools where bioeval has ${bioeval.length}`);
  if (silentSystem.includes("Task text is in `./solver-prompt.txt`")) {
    ok("AGENTS.md, the harness's research method, is in front of the model");
  } else bad("AGENTS.md never reached the model: the `instructions` key did not take");
  if (silentSystem.includes("wherever AGENTS.md says `deepseek_search`, use `websearch`")) {
    ok("and so is the image's search note, which redirects AGENTS.md to the search this image has");
  } else bad("the search note never reached the model, so AGENTS.md still points it at a tool that is not there");

  await question("bioresearch", `[[bio]]{"steps":[{"tool":"shell","input":{"command":"echo probe"}}],"final":"done"}`);
  const research = relay.toolLists.at(-1) ?? [];
  console.log(`   bioresearch is offered ${research.length} tools`);
  if (research.includes("skill")) ok("bioresearch has the skill tool: that is the agent to demo the skills with");
  else bad("bioresearch is not offered the skill tool");

  // 3. the audit's step cap, and its own tool list
  const twenty = Array.from({ length: 20 }, (_, i) => ({ tool: "shell", input: { command: `echo audit-${i}` } }));
  const child = `[[bio]]${JSON.stringify({ steps: twenty, final: "AUDIT LEDGER" })}`;
  const beforeAudit = relay.systemPrompts.filter((s) => s.includes(VERIFIER_MARK)).length;
  await question("bioeval", `[[bio]]${JSON.stringify({ steps: [{ tool: "subagent", input: { agent: "verifier", description: "blind audit", prompt: child } }], final: "dispatched" })}`);
  for (let i = 0; i < 90; i += 1) {
    await sleep(1000);
    const n = relay.systemPrompts.filter((s) => s.includes(VERIFIER_MARK)).length - beforeAudit;
    if (n >= 14) break;
  }
  await sleep(3000);
  const auditCalls = relay.systemPrompts.filter((s) => s.includes(VERIFIER_MARK)).length - beforeAudit;
  const auditTools = toolsOf(VERIFIER_MARK);
  console.log(`\n3. the blind audit ran ${auditCalls} model call(s) of the 20 it was scripted for`);
  if (auditCalls === 14) ok("the audit stopped at 14 steps, the cap all three recorded audits show");
  else bad(`the audit ran ${auditCalls} steps, not the 14 the harness configures`);
  for (const t of ["shell", "read", "glob", "grep", "websearch", "webfetch"]) {
    if (auditTools.includes(t)) ok(`the audit has ${t}, which its own system prompt tells it to use`);
    else bad(`the audit's system prompt names ${t} but it is not offered`);
  }
  if (!auditTools.includes("subagent")) ok("the audit cannot spawn anything itself");
  else bad("the audit is offered subagent");

  // 4. case-03's figure, as the model receives it
  // stage-case.py puts the figure where the question names it, which for case-03 is images/.
  const figure = fs.existsSync(path.join(ws, "images")) ? `/workspace/images/${fs.readdirSync(path.join(ws, "images"))[0]}` : "/workspace/figure.png";
  console.log(`\n4. reading ${figure}`);
  const beforeRead = relay.bodies.length;
  await question("bioeval", `[[bio]]{"steps":[{"tool":"read","input":{"path":"${figure}"}}],"final":"seen"}`);
  // A 2.8 MB figure takes a moment to fit and encode; wait for it rather than guessing a delay.
  for (let i = 0; i < 90; i += 1) {
    if (relay.bodies.slice(beforeRead).some((b) => /image_url|"type":"image"|data:image/.test(b))) break;
    await sleep(1000);
  }
  const sinceRead = relay.bodies.slice(beforeRead);
  const withImage = sinceRead.find((b) => /image_url|"type":"image"|data:image/.test(b)) ?? "";
  const imageParts = (withImage.match(/"type":"image[^"]*"/g) ?? []).length;
  const encoding = /data:(image\/[a-z]+);base64/.exec(withImage)?.[1] ?? "none";
  const readResult = `${(withImage.length / 1024).toFixed(0)} KiB request, encoded as ${encoding}`;
  console.log(`   ${imageParts} image part(s) in the request; read answered: ${readResult}`);
  if (imageParts > 0) ok("the figure reached the model as an image, not as a path");
  else bad("no image part reached the model: case-03 cannot be demonstrated this way");
  const imgFit = (d(["logs", name]).stdout + d(["logs", name]).stderr).split("\n").filter((l) => /img-fit/.test(l));
  if (imgFit.length) console.log(imgFit.slice(0, 3).map((l) => `   log   ${l.trim()}`).join("\n"));

  // 5. the literature search with no credentials
  // 5. the search the model gets: OpenCode's own, with no credential anywhere.
  const beforeSearch = relay.results.length;
  await question("bioeval", `[[bio]]{"steps":[{"tool":"websearch","input":{"query":"ADAR recruiting RNA editing"}}],"final":"searched"}`);
  for (let i = 0; i < 60; i += 1) {
    if (relay.resultsOf("websearch").length) break;
    await sleep(1000);
  }
  const search = (relay.resultsOf("websearch").at(-1) ?? "").replace(/\s+/g, " ");
  console.log(`\n5. websearch, with no API key set, answered: ${search.slice(0, 220) || "(nothing)"}`);
  if (/https?:\/\//.test(search) && search.length > 200) ok("search works with no credential (tinyfish keyless); the demo host must reach agent.tinyfish.ai");
  else bad(`search returned nothing usable: ${search.slice(0, 160) || "(nothing)"}`);
  if (!(relay.toolLists.at(-1) ?? []).includes("deepseek_search")) ok("the harness's case-local relay tool is not offered while its address is unset");
  else bad("deepseek_search is offered although nothing can answer it");

  // 5b. the provider document the server ended up with
  const cfg = await call("GET", "/api/config");
  const docs = JSON.parse(cfg.t || "{}");
  // Not /etc/opencode's: that one is root's pinned document. The other is the one with the
  // credential and the provider settings -- in the data volume through bio9, in root's own
  // directory (OPENCODE_CONFIG_DIR) from bio10.
  const own = (Array.isArray(docs) ? docs : (docs.data ?? [])).find((doc) => /opencode\.jsonc?$/.test(doc.path ?? "")
    && !String(doc.path ?? "").startsWith("/etc/opencode")) ?? {};
  const provider = own.info?.providers?.innoscale ?? {};
  const settings = JSON.stringify(provider.settings ?? {}).replace(/"apiKey":"[^"]*"/, '"apiKey":"<given>"');
  console.log(`\n5b. the runtime user's provider document: settings ${settings}, body ${JSON.stringify(provider.body ?? {})}`);
  if ((provider.settings ?? {}).headerTimeout === 1_800_000 && (provider.settings ?? {}).chunkTimeout === 1_800_000) {
    ok("the harness's 30-minute timeouts reached the provider the server uses (2.4.3 defaults to 5 and 15 minutes)");
  } else bad(`the provider document does not carry the harness's timeouts: ${settings}`);

  // 6. the shared workspace
  console.log(`\n6. the workspace holds: ${inWorkspace.join(", ")}`);
  if (inWorkspace.includes("protocol.pdf") && inWorkspace.includes("figure.png")) {
    console.log("   note  staging does not clear the earlier case: both cases' attachments are there, and");
    console.log("         solver-prompt.txt is the later case's. Stage one case per workspace, or clear it first.");
  }
  const stale = d(["exec", name, "sh", "-lc", "cat /workspace/solver-prompt.txt | head -c 120"]).stdout.replace(/\s+/g, " ");
  console.log(`   solver-prompt.txt now starts: ${stale.slice(0, 110)}`);

  // 7. the skills, where the skills themselves say they are
  // Five of the baked skills tell the model to run `python3 .skills/<name>/scripts/<x>.py`, relative to
  // the session directory. The entrypoint links the baked library in under that name; without the link
  // the command is an ENOENT and the model has to work out the absolute path from the skill wrapper.
  console.log("\n7. the skills under the name the skills use");
  const link = d(["exec", name, "sh", "-lc", "readlink /workspace/.skills; cat /workspace/.skills/citation-management/SKILL.md | head -c 40"]).stdout.trim();
  if (link.startsWith("/opt/innoscale/skills")) ok(`/workspace/.skills -> ${link.split("\n")[0]}, and a SKILL.md reads through it`);
  else bad(`/workspace/.skills is not the baked library: ${link.slice(0, 120) || "(missing)"}`);
  const documented = d(["exec", name, "sh", "-lc", "cd /workspace && python3 .skills/citation-management/scripts/format_bibtex.py --help 2>&1 | head -1"]).stdout.trim();
  if (/^usage: format_bibtex\.py/.test(documented)) ok("the command a SKILL.md writes out runs as written");
  else bad(`the documented command does not run: ${documented.slice(0, 160)}`);
  const seeded = (d(["logs", name]).stdout + d(["logs", name]).stderr).split("\n").find((l) => l.includes("seeded ")) ?? "";
  if (/seeded [^,]*bio_tools\.py.*\.skills/.test(seeded)) ok("the start line says what it put in the workspace, the link included");
  else bad(`the start line does not mention the link: ${seeded.trim().slice(-120) || "(no line)"}`);
  // And the link must stay invisible to the measured agent's own search, or every glob would drown in
  // 229 skills. Measured: glob and grep do not follow it.
  const beforeGlob = relay.resultsOf("glob").length;
  await question("bioeval", `[[bio]]{"steps":[{"tool":"glob","input":{"pattern":"**/*.py"}}],"final":"globbed"}`);
  for (let i = 0; i < 30; i += 1) {
    if (relay.resultsOf("glob").length > beforeGlob) break;
    await sleep(1000);
  }
  const globbed = relay.resultsOf("glob").at(-1) ?? "";
  if (!/\.skills/.test(globbed)) ok(`bioeval's own glob does not follow it (${globbed.split("\n").filter((l) => /\.py$/.test(l.trim())).length} .py files in the workspace)`);
  else bad("the link leaks into bioeval's glob, which would change what the measured agent sees");

  fs.writeFileSync("/tmp/bio-offer.log", d(["logs", name]).stdout + d(["logs", name]).stderr);
  console.log("\n   the container's log: /tmp/bio-offer.log");
} catch (error) {
  failures += 1;
  console.error(`offer: ${error.stack ?? error.message}`);
} finally {
  d(["rm", "-f", name]);
  await relay.close();
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(dt, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : "\nwhat the model is offered is what the cases need");
process.exit(failures ? 1 : 0);

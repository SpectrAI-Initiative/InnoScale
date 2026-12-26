/**
 * seq-options: when does it arm, and when is it silent?
 *
 * The plugin is the sequential blind option reveal that case 3 demonstrates. It is not like the other
 * six: it reads the question from `solver-prompt.txt`, parses its option block and rewrites that file
 * on disk, all once, when the plugins are set up -- which happens at the server's first session, not
 * at every session. So it binds to one question for the life of the container.
 *
 * This measures exactly that, because the demo has to work with it:
 *   A. armed    the question is in the workspace before the container's first session: the plugin says
 *               "active: N options" and takes over the option reveal. The server may already be up --
 *               the plugins are set up at the first session, not at the start.
 *   B. silent   the question arrives after a session has already run: the plugin has decided there was
 *               none, and stays inactive for the life of the container.
 *
 * So a SEE/sequential question needs its own container, with the question staged before that
 * container's first session. That is also true of BIOAGENT_SEQ_OPTIONS itself, which is set per container while the
 * three LAB cases were measured without it.
 *
 *     node test/seq.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio27";
const DOCKER = (process.env.DOCKER ?? "sudo -n docker").split(" ");
const PORT = 14098, PASSWORD = "pw", RELAY_KEY = "k", MODEL = "innoscale-relay";
// The question comes out of the image, which is what is shipped. T09 is the
// five-option one, so its block is the widest reveal the plugin has to do.
const CASE_PROMPT = "/opt/innoscale/bio-cases/T09_see_immunology_5opt_rgba/input/prompt.txt";
// The opening of MULTI_SELECT_NOTE, which the plugin restates in a conversation
// where the one-at-a-time review cannot run. It has to be a phrase of the note
// and of nothing else: the note ends by asking for a `criterion -> marked
// letters -> final letters` line, but AGENTS.md asks for that line too, and
// AGENTS.md is in every system prompt -- so matching on that would pass
// whether or not the note was ever sent.
const RULE = "[harness] This question asks for every statement that holds";
// The rule for a question that never says how many to pick. Unique to
// UNDECLARED_COUNT_NOTE, and absent from AGENTS.md -- asserting on wording the
// system prompt also carries is how the earlier version of this test passed
// while the rule reached nothing.
const UNDECLARED = "[harness] This question does not say how many options to pick";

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

/** Runs one container with the question staged before or after the first session; returns its log. */
async function run({ stageBefore, label, seqEnv = true, agent = "bioeval", ask = null, extraEnv = [] }) {
  const name = `bio-seq-test-${process.pid}-${label ?? (stageBefore ? "before" : "after")}`;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "seq-ws-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "seq-dt-"));
  fs.chmodSync(workspace, 0o777);
  fs.chmodSync(data, 0o777);
  const useBridge = process.platform !== "linux";
  let questionText = null;
  if (stageBefore || !ask) {
    const question = docker(["run", "--rm", "--entrypoint", "cat", IMAGE, CASE_PROMPT]);
    if (question.status !== 0 || !question.stdout.includes("[Options]:")) {
      throw new Error(`could not read ${CASE_PROMPT} out of the image: ${(question.stderr || "").slice(0, 200)}`);
    }
    questionText = question.stdout;
  }
  const stageQuestion = () => {
    if (!questionText) return;
    if (useBridge) {
      const cp = spawnSync(DOCKER[0], [...DOCKER.slice(1), "exec", "-i", "-u", "0", name, "sh", "-c",
        "mkdir -p /workspace && cat > /workspace/solver-prompt.txt && chmod 666 /workspace/solver-prompt.txt"],
        { input: questionText, encoding: "utf8" });
      if (cp.status !== 0) throw new Error(`docker exec stage failed: ${(cp.stderr || "").slice(0, 200)}`);
      return;
    }
    const staged = path.join(workspace, "solver-prompt.txt");
    fs.writeFileSync(staged, questionText);
    // The plugin rewrites this file in place, as uid 1000 inside the
    // container. Whoever runs this test owns it on the host -- root, when the
    // test is run under sudo to reach docker -- so the mode has to say that
    // the container's user may write it, or the plugin cannot arm.
    fs.chmodSync(staged, 0o666);
  };
  if (stageBefore && !useBridge) stageQuestion();

  const relay = await startRelay({ apiKey: RELAY_KEY, model: MODEL });
  const url = relay.url.replace("RELAY_HOST", useBridge ? "host.docker.internal" : "127.0.0.1");
  docker(["rm", "-f", name]);
  const started = docker(["run", "-d", "--name", name,
    ...(useBridge ? ["-p", `127.0.0.1:${PORT}:${PORT}`, "--add-host=host.docker.internal:host-gateway"] : ["--network", "host"]),
    "-e", `OPENCODE_SERVER_PASSWORD=${PASSWORD}`, "-e", `INNOSCALE_RELAY_BASE_URL=${url}`,
    "-e", `INNOSCALE_RELAY_API_KEY=${RELAY_KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`,
    "-e", `PORT=${PORT}`, ...(seqEnv ? ["-e", "BIOAGENT_SEQ_OPTIONS=1"] : []), ...extraEnv,
    ...(useBridge ? [] : ["-v", `${workspace}:/workspace`, "-v", `${data}:/data/opencode`]),
    // SEQ_PLUGIN=<host path to index.js> runs that copy of the plugin in place
    // of the image's, for narrowing down why a hook did or did not fire.
    ...(process.env.SEQ_PLUGIN
      ? ["-v", `${process.env.SEQ_PLUGIN}:/opt/innoscale/bio-harness/plugins/seq-options/index.js:ro`]
      : []),
    IMAGE]);
  if (started.status !== 0) {
    throw new Error(`docker run failed: ${(started.stderr || "").slice(0, 300)}`);
  }
  try {
    for (let i = 0; i < 90; i += 1) {
      const r = await call("GET", "/api/info").catch(() => ({ status: 0 }));
      if (r.status === 200) break;
      await sleep(1000);
    }
    if (stageBefore && useBridge) stageQuestion();
    if (!stageBefore) {
      // A session first, which is when the plugins are set up: by the time the question is staged,
      // seq-options has already looked for it and found nothing.
      const first = await call("POST", "/api/session", {
        location: { directory: "/workspace" },
        model: { providerID: "innoscale", id: MODEL },
        agent: "bioeval",
      });
      const firstID = JSON.parse(first.text).data.id;
      await call("POST", `/api/session/${firstID}/prompt`, {
        text: `[[bio]]${JSON.stringify({ steps: [{ tool: "shell", input: { command: "echo warmup" } }] })}`,
      });
      await sleep(25_000);
      stageQuestion();
    }
    const made = await call("POST", "/api/session", {
      location: { directory: "/workspace" },
      model: { providerID: "innoscale", id: MODEL },
      agent,
    });
    const parsedSession = JSON.parse(made.text);
    if (!parsedSession.data) throw new Error(`session refused: ${made.status} ${made.text.slice(0, 200)}`);
    const sessionID = parsedSession.data.id;
    const script = JSON.stringify({ steps: [{ tool: "shell", input: { command: "echo seq" } }] });
    await call("POST", `/api/session/${sessionID}/prompt`, {
      text: ask ? `[[bio]]${script}\n\n${ask}` : `[[bio]]${script}`,
    });
    await sleep(30_000);
    const log = (docker(["logs", name]).stdout + docker(["logs", name]).stderr)
      .split("\n")
      .filter((line) => line.includes("seq-options:"))
      .join("\n");
    return { log, bodies: relay.bodies.join("\n"), rawBodies: [...relay.bodies] };
  } finally {
    docker(["rm", "-f", name]);
    await relay.close();
  }
}

const before = (await run({ stageBefore: true })).log;
console.log(`A: the question staged before the container's first session:\n    ${before.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("armed: seq-options takes over the option reveal", /active: \d+ options/.test(before), /active: \d+ options/.exec(before)?.[0]);

const after = (await run({ stageBefore: false })).log;
console.log(`\nB: the question staged after a session had already run:\n    ${after.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("silent: a question that arrives after the first session does not arm it",
  /no solver-prompt.txt/.test(after) && !/active: \d+ options/.test(after),
  "so a sequential question needs its own container, staged before its first session");

// C. A conversation asking for every statement that holds. There is no
// solver-prompt.txt and no BIOAGENT_SEQ_OPTIONS, so the one-at-a-time review
// cannot run -- the rule it would have enforced has to reach the model anyway,
// and the relay is where that is proved: it records what was actually sent.
const multi = await run({
  stageBefore: false, label: "multi", seqEnv: false, agent: "bioresearch",
  ask: "Looking at Figure 3, which statements about the knockout are correct?",
});
console.log(`\nC: a conversation that asks for every letter:\n    ${multi.log.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("the selection rule reaches the model in a conversation", multi.bodies.includes(RULE),
  multi.bodies.includes(RULE) ? "found in what the relay received" : "NOT in any request body");

// D. The same container shape, asking for one letter. The rule must not appear:
// restating it on a single-answer question is how an answer gets padded.
const single = await run({
  stageBefore: false, label: "single", seqEnv: false, agent: "bioresearch",
  ask: "Looking at Figure 3, which one of the following is correct?",
});
console.log(`\nD: a conversation that asks for one letter:\n    ${single.log.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("a single-answer conversation is left alone", !single.bodies.includes(RULE),
  single.bodies.includes(RULE) ? "the rule was sent anyway" : "the rule was not sent");

// E. The shape the real cases actually have: options, and a question that names
// no number. On bio18 this reached the model with no rule at all -- neither cue
// matched "判断下列...的是", which is how T07..T10 were answered as if one letter
// were wanted. The rule that fires here must be the undeclared-count one, and
// must not be the every-letter one, whose claim that the answer "may well be
// more than one" is wrong for T07.
const undeclaredAsk = [
    "Please answer the following question. If it is a choice question, it may",
    "be either single-choice or multiple-choice.",
    "",
    "[Question text]:",
    "根据图 3，判断下列说法中正确的是：",
    "",
    "[Options]:",
    "A. 敲除后靶分子水平下降",
    "B. 定位未发生改变",
    "C. 对照组与实验组无差异",
    "D. 图中误差棒为标准差",
].join("\n");
const undeclared = await run({
  stageBefore: false, label: "undeclared", seqEnv: false, agent: "bioresearch",
  ask: undeclaredAsk,
});
const undeclaredAgentBodies = undeclared.rawBodies
  .map((raw) => JSON.parse(raw))
  .filter((b) => (b.tools ?? []).length > 0)
  .map((b) => JSON.stringify(b))
  .join("\n");
console.log(`\nE: a proposition MCQ in conversation mode (bio22 default conversationSeqOptions=true):\n    ${undeclared.log.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("bio22 arms full sequential blind review on conversation MCQs",
  /conversation-seq active: 4 options/.test(undeclared.log) && undeclaredAgentBodies.includes("Options shown so far (1 of 4)") && !undeclaredAgentBodies.includes("B. 定位未发生改变"),
  /conversation-seq active: 4 options/.exec(undeclared.log)?.[0] ?? "did not arm conversation-seq");
check("and does not inject either legacy soft note when sequential review is active",
  !undeclaredAgentBodies.includes(UNDECLARED) && !undeclaredAgentBodies.includes(RULE),
  "legacy soft notes suppressed");

// F. Kill-switch BIOAGENT_CONV_SEQ_OPTIONS=0 restores bio21 silent fallback.
const convOff = await run({
  stageBefore: false, label: "conv-off", seqEnv: false, agent: "bioresearch",
  extraEnv: ["-e", "BIOAGENT_CONV_SEQ_OPTIONS=0"],
  ask: undeclaredAsk,
});
console.log(`\nF: same question with BIOAGENT_CONV_SEQ_OPTIONS=0:\n    ${convOff.log.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("BIOAGENT_CONV_SEQ_OPTIONS=0 disables sequential review and stays silent",
  !/conversation-seq active/.test(convOff.log) && !convOff.bodies.includes(UNDECLARED) && !convOff.bodies.includes(RULE),
  "silent fallback confirmed");

// G. With BIOAGENT_CONV_SEQ_OPTIONS=0 and BIOAGENT_UNDECLARED_COUNT=1, the legacy switch still works.
const switched = await run({
  stageBefore: false, label: "undeclared-on", seqEnv: false, agent: "bioresearch",
  extraEnv: ["-e", "BIOAGENT_CONV_SEQ_OPTIONS=0", "-e", "BIOAGENT_UNDECLARED_COUNT=1"],
  ask: undeclaredAsk,
});
console.log(`\nG: same question with BIOAGENT_CONV_SEQ_OPTIONS=0 + BIOAGENT_UNDECLARED_COUNT=1:\n    ${switched.log.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("the legacy undeclared-count switch still turns the per-option note on",
  switched.bodies.includes(UNDECLARED),
  switched.bodies.includes(UNDECLARED) ? "found in what the relay received" : "NOT in any request body");

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;

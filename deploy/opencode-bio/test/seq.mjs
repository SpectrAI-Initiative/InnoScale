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

const IMAGE = process.argv[2] ?? "innoscale-opencode-runtime:v2.4.3-bio10";
const DOCKER = (process.env.DOCKER ?? "sudo -n docker").split(" ");
const PORT = 14098, PASSWORD = "pw", RELAY_KEY = "k", MODEL = "innoscale-relay";
// The question comes out of the image, which is what is shipped.
const CASE_PROMPT = "/opt/innoscale/bio-cases/case-03-multimodal-see/input/prompt.txt";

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
async function run({ stageBefore }) {
  const name = `bio-seq-test-${process.pid}-${stageBefore ? "before" : "after"}`;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "seq-ws-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "seq-dt-"));
  fs.chmodSync(workspace, 0o777);
  fs.chmodSync(data, 0o777);
  const question = docker(["run", "--rm", "--entrypoint", "cat", IMAGE, CASE_PROMPT]);
  if (question.status !== 0 || !question.stdout.includes("[Options]:")) {
    throw new Error(`could not read ${CASE_PROMPT} out of the image: ${question.stderr.slice(0, 200)}`);
  }
  const stageQuestion = () => {
    fs.writeFileSync(path.join(workspace, "solver-prompt.txt"), question.stdout);
  };
  if (stageBefore) stageQuestion();

  const relay = await startRelay({ apiKey: RELAY_KEY, model: MODEL });
  const url = relay.url.replace("RELAY_HOST", "127.0.0.1");
  docker(["rm", "-f", name]);
  docker(["run", "-d", "--name", name, "--network", "host",
    "-e", `OPENCODE_SERVER_PASSWORD=${PASSWORD}`, "-e", `INNOSCALE_RELAY_BASE_URL=${url}`,
    "-e", `INNOSCALE_RELAY_API_KEY=${RELAY_KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`,
    "-e", `PORT=${PORT}`, "-e", "BIOAGENT_SEQ_OPTIONS=1",
    "-v", `${workspace}:/workspace`, "-v", `${data}:/data/opencode`, IMAGE]);
  try {
    for (let i = 0; i < 90; i += 1) {
      const r = await call("GET", "/api/info").catch(() => ({ status: 0 }));
      if (r.status === 200) break;
      await sleep(1000);
    }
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
      agent: "bioeval",
    });
    const sessionID = JSON.parse(made.text).data.id;
    await call("POST", `/api/session/${sessionID}/prompt`, {
      text: `[[bio]]${JSON.stringify({ steps: [{ tool: "shell", input: { command: "echo seq" } }] })}`,
    });
    await sleep(30_000);
    return (docker(["logs", name]).stdout + docker(["logs", name]).stderr)
      .split("\n")
      .filter((line) => line.includes("seq-options:"))
      .join("\n");
  } finally {
    docker(["rm", "-f", name]);
    await relay.close();
  }
}

const before = await run({ stageBefore: true });
console.log(`A: the question staged before the container's first session:\n    ${before.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("armed: seq-options takes over the option reveal", /active: \d+ options/.test(before), /active: \d+ options/.exec(before)?.[0]);

const after = await run({ stageBefore: false });
console.log(`\nB: the question staged after a session had already run:\n    ${after.replace(/\n/g, "\n    ") || "(nothing)"}`);
check("silent: a question that arrives after the first session does not arm it",
  /no solver-prompt.txt/.test(after) && !/active: \d+ options/.test(after),
  "so a sequential question needs its own container, staged before its first session");

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;

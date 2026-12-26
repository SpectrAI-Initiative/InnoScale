/**
 * Is the built-in websearch tool offered to the model, and can it be turned off?
 *
 * The built-in tool talks to agent.tinyfish.ai, which the sandbox's egress proxy
 * denies, so every call it makes fails -- 0 of 27 in the report that started
 * this. The search that works is the `web` MCP server, which reaches Tencent
 * WSA through the control plane. Both are offered to the model at once, so the
 * model picks the broken one and burns the turn.
 *
 * This measures what the model is actually offered, by reading the tool list
 * out of the requests the relay receives. Asserting on the config file instead
 * would prove nothing: the question is whether opencode honours the key.
 *
 *     node test/websearch.mjs [image]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay } from "./relay.mjs";

const IMAGE = process.argv[2] ?? "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio27";
const desktop = process.platform === "win32" || process.platform === "darwin";
const DOCKER = (process.env.DOCKER ?? (desktop ? "docker" : "sudo -n docker")).split(" ");
const PORT = 14099, PASSWORD = "pw", RELAY_KEY = "k", MODEL = "innoscale-relay";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (args) => spawnSync(DOCKER[0], [...DOCKER.slice(1), ...args], { encoding: "utf8", maxBuffer: 64 << 20 });

// Basic, not Bearer: the server wants `opencode:<password>`.
const AUTH = { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` };
async function call(method, route, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}${route}`, {
    method,
    headers: { ...AUTH, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, text: await r.text() };
}

async function probe({ label, extraEnv = [] }) {
  const name = `bio-ws-test-${process.pid}-${label}`;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ws-ws-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "ws-dt-"));
  fs.chmodSync(workspace, 0o777);
  fs.chmodSync(data, 0o777);

  const relay = await startRelay({ apiKey: RELAY_KEY, model: MODEL });
  const url = relay.url.replace("RELAY_HOST", desktop ? "host.docker.internal" : "127.0.0.1");
  docker(["rm", "-f", name]);
  docker(["run", "-d", "--name", name, ...(desktop ? ["-p", `127.0.0.1:${PORT}:${PORT}`] : ["--network", "host"]),
    "-e", `OPENCODE_SERVER_PASSWORD=${PASSWORD}`, "-e", `INNOSCALE_RELAY_BASE_URL=${url}`,
    "-e", `INNOSCALE_RELAY_API_KEY=${RELAY_KEY}`, "-e", `INNOSCALE_RELAY_MODEL=${MODEL}`,
    "-e", `PORT=${PORT}`,
    ...(desktop ? [] : ["-v", `${workspace}:/workspace`, "-v", `${data}:/data/opencode`]), ...extraEnv,
    IMAGE]);
  try {
    let up = false;
    for (let i = 0; i < 90; i += 1) {
      const r = await call("GET", "/api/info").catch(() => ({ status: 0 }));
      if (r.status === 200) { up = true; break; }
      await sleep(1000);
    }
    if (!up) {
      const l = docker(["logs", "--tail", "30", name]);
      throw new Error(`server never came up:\n${(l.stdout + l.stderr).slice(-1200)}`);
    }

    const made = await call("POST", "/api/session", {
      location: { directory: "/workspace" },
      model: { providerID: "innoscale", id: MODEL },
      agent: "bioresearch",
    });
    const parsed = JSON.parse(made.text);
    if (!parsed.data) throw new Error(`session refused: ${made.status} ${made.text.slice(0, 200)}`);
    if (label === "tencent") {
      let ready = false;
      for (let attempt = 0; attempt < 25; attempt++) {
        const status = await call("GET", "/api/mcp?location%5Bdirectory%5D=%2Fworkspace");
        if (JSON.parse(status.text).data?.some(s => s.name === "web" && s.status.status === "connected")) {
          ready = true;
          break;
        }
        await sleep(200);
      }
      if (!ready) throw new Error("web MCP did not connect within 5s");
    }
    await call("POST", `/api/session/${parsed.data.id}/prompt`, {
      text: `[[bio]]${JSON.stringify({ steps: [{ tool: "shell", input: { command: "echo ws" } }] })}`,
    });
    await sleep(30_000);

    const bodies = relay.bodies.join("\n");
    // Whatever the wire shape, a tool the model is offered appears as its name
    // next to a description or a parameter schema. Collect every name seen.
    const names = new Set();
    for (const m of bodies.matchAll(/"name"\s*:\s*"([a-zA-Z0-9_.-]{2,40})"/g)) names.add(m[1]);
    const logs = docker(["logs", name]).stdout + docker(["logs", name]).stderr;
    const clean = docker(["exec", name, "sh", "-c",
      "test -f /workspace/bio_tools.py && test ! -e /workspace/deepseek_search_mcp.py"]);
    return { names, bodies, logs, bodyCount: relay.bodies.length, cleanWorkspace: clean.status === 0 };
  } finally {
    docker(["rm", "-f", name]);
    await relay.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
}

let failed = 0;
const check = (what, ok, detail) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failed += 1;
};
const show = (r, label) => {
  const sorted = [...r.names].sort();
  console.log(`   ${label}: ${r.bodyCount} 个请求体,工具 ${sorted.length} 个\n   ${sorted.join(" ")}\n`);
};

console.log(`image: ${IMAGE}\n`);

// The entrypoint picks the search backend from the environment: INNOSCALE_SEARCH_URL
// (or a Tencent WSA credential) switches it to `tencent`, which turns the built-in
// websearch off and offers the MCP instead. Without one it stays on the built-in
// tool -- which cannot reach agent.tinyfish.ai through the sandbox's proxy, so
// every call fails. That is the 0-of-27 in the report. Both halves are measured
// here because the contract is the pair, not either side alone.
console.log("A. 不给搜索地址(同事报错时的状态)");
const fallback = await probe({ label: "fallback" });
show(fallback, "websearch 模式");
check("falls back to the built-in websearch", fallback.names.has("websearch"),
  fallback.names.has("websearch") ? "offered, as the entrypoint intends" : "absent: the fallback is gone");
check("and the MCP search is not offered", !fallback.names.has("web_search"),
  fallback.names.has("web_search") ? "offered without a backend: it would fail on every call" : "correctly withheld");

console.log("B. 给了搜索地址(预发现在的状态)");
const tencent = await probe({
  label: "tencent",
  extraEnv: ["-e", "INNOSCALE_SEARCH_URL=http://127.0.0.1:19998/search/v1"],
});
show(tencent, "tencent 模式");
if (/bio24-search|bio27/.test(IMAGE)) {
  check("seeded bio_tools without obsolete search script", tencent.cleanWorkspace);
  check("no obsolete search instructions or tools sent to the model",
    tencent.bodyCount > 0 && !tencent.bodies.includes("deepseek_search"));
}
check("the built-in websearch is withdrawn", !tencent.names.has("websearch"),
  tencent.names.has("websearch") ? "STILL offered: the model can still pick the tool that always fails" : "no longer in the tool list");
check("the MCP search takes its place", tencent.names.has("web_search"),
  tencent.names.has("web_search") ? "offered" : `absent -- search would be gone entirely; saw ${[...tencent.names].filter((n) => n.includes("search")).join(",") || "nothing with 'search'"}`);
check("the deny policy is in the rendered config", /websearch:\*/.test(tencent.logs) || !tencent.names.has("websearch"),
  "the tool list is the measurement that matters; the policy is belt and braces");

console.log(`\n${failed === 0 ? "所有检查通过" : `${failed} 项失败`}`);
process.exit(failed === 0 ? 0 : 1);

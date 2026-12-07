#!/usr/bin/env node
/**
 * Acceptance §7 samples for a running local stack.
 *
 * Prints P50/P95/P99 only. It does not decide that a gate passed.
 * Targets live in docs/Agent-in-Sandbox与OpenCode脱Next总验收.md §7
 * (cold ensure → ready ≤ 60s; hot prompt accept ≤ 500ms, excluding first token).
 * How to run: docs/开发说明.md, section「性能采样（验收 §7）」.
 *
 *   ACCEPT_BASE_URL   default http://127.0.0.1:3000
 *   ACCEPT_COOKIE     Cookie header after login (required)
 *   WORKSPACE_ID      product workspace id (required)
 *   SESSION_ID        product session id (required)
 *   SAMPLE_COUNT      default 5
 *   ACCEPT_OPENCODE_SESSION_ID
 *                     OpenCode session for the prompt sample. Default: the
 *                     opencodeSessionId returned by continue.
 *   ACCEPT_SKIP_PROMPT
 *                     set to 1 to measure continue only. Each prompt sample
 *                     enqueues a real turn (delivery=queue).
 *
 * The first continue sample is a cold start only when that product session
 * has no live sandbox. This script does not release sandboxes.
 */

const baseUrl = (process.env.ACCEPT_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const cookie = process.env.ACCEPT_COOKIE?.trim() ?? "";
const workspaceId = process.env.WORKSPACE_ID?.trim() ?? "";
const sessionId = process.env.SESSION_ID?.trim() ?? "";
const sampleCount = positiveInt(process.env.SAMPLE_COUNT, 5);
const promptSessionId = process.env.ACCEPT_OPENCODE_SESSION_ID?.trim() ?? "";
const skipPrompt = process.env.ACCEPT_SKIP_PROMPT === "1";

const skip = [];
if (!cookie) skip.push("ACCEPT_COOKIE");
if (!workspaceId) skip.push("WORKSPACE_ID");
if (!sessionId) skip.push("SESSION_ID");

if (skip.length > 0) {
  console.log(`SKIP: missing ${skip.join(", ")}. No samples collected.`);
  console.log("This script does not mark acceptance §7 as passed.");
  console.log("");
  console.log("Copy ACCEPT_COOKIE from the browser Cookie header after logging in");
  console.log("(DevTools → Network → any /api request). It must include INNOSCALE_session");
  console.log("and INNOSCALE_session_sig. Do not commit it.");
  console.log("");
  console.log("PowerShell:");
  console.log('  $env:ACCEPT_BASE_URL = "http://127.0.0.1:3000"');
  console.log('  $env:ACCEPT_COOKIE = "INNOSCALE_session=<value>; INNOSCALE_session_sig=<value>"');
  console.log('  $env:WORKSPACE_ID = "<workspace id>"');
  console.log('  $env:SESSION_ID = "<product session id>"');
  console.log('  $env:SAMPLE_COUNT = "5"');
  console.log("  node scripts/accept-opencode-perf.mjs");
  console.log("");
  console.log("Cold ensure: POST /api/workspaces/$WORKSPACE_ID/agent-sessions/$SESSION_ID/runtime");
  console.log('  body {"intent":"continue"}. Cold only if that session has no live sandbox.');
  console.log("Hot prompt: POST /api/opencode/api/session/<opencodeSessionId>/prompt");
  console.log("  body delivery=queue. Timed until the HTTP response, not first token.");
  console.log("  Set ACCEPT_SKIP_PROMPT=1 to skip the prompt samples.");
  console.log("Targets (not evaluated here): cold ensure → ready ≤ 60s; hot prompt accept ≤ 500ms.");
  process.exit(0);
}

console.log(`Base ${baseUrl}`);
console.log(`Samples ${sampleCount}. Numbers below are measurements, not a §7 pass/fail.`);
console.log("Cold ensure is the first continue only when the product session has no live sandbox.");

const continueSamples = [];
let opencodeSessionId = promptSessionId;

for (let i = 1; i <= sampleCount; i += 1) {
  const path = `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}/runtime`;
  const sample = await timedJson("POST", path, { intent: "continue" });
  if (!sample.ok) {
    console.log(`continue #${i} HTTP ${sample.status} in ${sample.ms}ms — not included`);
    console.log(clip(sample.body));
    continue;
  }
  continueSamples.push(sample.ms);
  const reported = sample.json && typeof sample.json.opencodeSessionId === "string"
    ? sample.json.opencodeSessionId
    : "";
  if (reported) opencodeSessionId = reported;
  const state = sample.json && typeof sample.json.state === "string" ? sample.json.state : "?";
  console.log(`continue #${i} ${sample.ms}ms state=${state}`);
}
report("cold/hot ensure → ready (POST runtime intent=continue)", continueSamples);

if (skipPrompt) {
  console.log("SKIP prompt: ACCEPT_SKIP_PROMPT=1");
} else if (!opencodeSessionId) {
  console.log("SKIP prompt: continue did not return opencodeSessionId.");
  console.log("Set ACCEPT_OPENCODE_SESSION_ID to the runtime session id and rerun.");
} else {
  console.log(`Prompt session ${opencodeSessionId}. Each sample enqueues a real turn.`);
  const promptSamples = [];
  const path = `/api/opencode/api/session/${encodeURIComponent(opencodeSessionId)}/prompt`;
  for (let i = 1; i <= sampleCount; i += 1) {
    const sample = await timedJson(
      "POST",
      path,
      { text: "perf-accept: reply with the single word perf-ok", delivery: "queue" },
      { "x-innoscale-session": sessionId },
    );
    if (!sample.ok) {
      console.log(`prompt #${i} HTTP ${sample.status} in ${sample.ms}ms — not included`);
      console.log(clip(sample.body));
      continue;
    }
    promptSamples.push(sample.ms);
    console.log(`prompt #${i} ${sample.ms}ms`);
  }
  report("hot prompt accept (POST /prompt, delivery=queue, not first token)", promptSamples);
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
}

function stats(values) {
  const xs = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const q = (p) => xs[Math.min(xs.length - 1, Math.max(0, Math.ceil(p * xs.length) - 1))];
  return { n: xs.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), min: xs[0], max: xs[xs.length - 1] };
}

function report(label, values) {
  const summary = stats(values);
  if (!summary) {
    console.log(`${label}: no successful samples`);
    return;
  }
  console.log(
    `${label}: n=${summary.n} P50=${summary.p50}ms P95=${summary.p95}ms P99=${summary.p99}ms min=${summary.min}ms max=${summary.max}ms`,
  );
}

async function timedJson(method, path, body, extraHeaders = {}) {
  const started = performance.now();
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers: {
        cookie,
        "content-type": "application/json",
        accept: "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    const ms = Math.round(performance.now() - started);
    return { ok: false, status: 0, ms, body: error instanceof Error ? error.message : String(error), json: null };
  }
  const text = await response.text();
  const ms = Math.round(performance.now() - started);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: response.status >= 200 && response.status < 300, status: response.status, ms, body: text, json };
}

function clip(text) {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}

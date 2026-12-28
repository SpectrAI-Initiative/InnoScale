#!/usr/bin/env node
/**
 * I5 / H01 for a running local stack: release a sandbox so L1 COS sync runs.
 *
 * Prints SKIP and exits 0 when ACCEPT_COOKIE, WORKSPACE_ID, or SESSION_ID is
 * missing. It does not decide H02 (another browser) or H03 (checkpoint restore).
 * How to run: docs/ops/开发说明.md, section「对话回显（COS L1）」.
 *
 *   ACCEPT_BASE_URL      default http://127.0.0.1:3000
 *   ACCEPT_COOKIE        Cookie header after login (required)
 *   WORKSPACE_ID         product workspace id (required)
 *   SESSION_ID           product session id (required)
 *   SANDBOX_CHECKPOINTS  off or unset: POST release with no force. Hooks are
 *                        absent, so release must succeed and still run L1.
 *                        auto or cos: POST { force: true } so a failed L2
 *                        checkpoint cannot keep the instance and skip L1.
 *
 * Flow: POST continue → GET the product session (opencode may be absent) →
 * POST /api/sandbox/sessions/:SESSION_ID/release → GET again and require
 * opencode.messages to be an array.
 */

const baseUrl = (process.env.ACCEPT_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const cookie = process.env.ACCEPT_COOKIE?.trim() ?? "";
const workspaceId = process.env.WORKSPACE_ID?.trim() ?? "";
const sessionId = process.env.SESSION_ID?.trim() ?? "";
const checkpoints = (process.env.SANDBOX_CHECKPOINTS ?? "off").trim() || "off";
const force = checkpoints !== "off";

const skip = [];
if (!cookie) skip.push("ACCEPT_COOKIE");
if (!workspaceId) skip.push("WORKSPACE_ID");
if (!sessionId) skip.push("SESSION_ID");

if (skip.length > 0) {
  console.log(`SKIP: missing ${skip.join(", ")}. No I5 sample collected.`);
  console.log("This script does not mark acceptance I5 H02 or H03 as passed.");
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
  console.log('  $env:SANDBOX_CHECKPOINTS = "off"');
  console.log("  node scripts/accept-opencode-i5.mjs");
  console.log("");
  console.log("H01: POST continue, GET the product session, POST release, GET again.");
  console.log("SANDBOX_CHECKPOINTS=off releases without force. auto/cos sends force:true.");
  console.log("Pass only when the second GET body has opencode.messages (an array).");
  process.exit(0);
}

console.log(`Base ${baseUrl}`);
console.log(`I5 H01 workspace=${workspaceId} session=${sessionId} SANDBOX_CHECKPOINTS=${checkpoints}`);
console.log(force
  ? "release body { force: true } (checkpoints are not off)"
  : "release body {} (checkpoints off: release must succeed without force)");

const runtimePath = `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}/runtime`;
const sessionPath = `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}`;
const releasePath = `/api/sandbox/sessions/${encodeURIComponent(sessionId)}/release`;

const continued = await timedJson("POST", runtimePath, { intent: "continue" });
if (!continued.ok) {
  fail(`continue HTTP ${continued.status}`, continued.body);
}
const state = continued.json && typeof continued.json.state === "string" ? continued.json.state : "?";
console.log(`continue HTTP ${continued.status} in ${continued.ms}ms state=${state}`);

const before = await timedJson("GET", sessionPath);
recordSnapshot("before release", before);

const released = await timedJson("POST", releasePath, force ? { force: true } : {});
if (!released.ok) {
  fail(`release HTTP ${released.status}`, released.body);
}
console.log(`release HTTP ${released.status} in ${released.ms}ms → ${clip(JSON.stringify(released.json ?? released.body))}`);

const after = await timedJson("GET", sessionPath);
if (!after.ok) {
  fail(`GET session HTTP ${after.status}`, after.body);
}

const opencode = snapshotOf(after.json);
const messages = opencode && Array.isArray(opencode.messages) ? opencode.messages : null;
if (!opencode) {
  fail("FAIL: session has no opencode field after release", after.body);
}
if (!messages) {
  fail("FAIL: opencode.messages is missing or not an array", after.body);
}

console.log(`PASS: opencode.messages length=${messages.length} syncedAt=${typeof opencode.syncedAt === "string" ? opencode.syncedAt : "(none)"}`);
console.log("An empty messages array still counts as a written snapshot. Seed a real turn before release when the rail must show text.");
process.exit(0);

function snapshotOf(json) {
  if (!json || typeof json !== "object" || !("opencode" in json)) return null;
  const opencode = json.opencode;
  if (!opencode || typeof opencode !== "object") return null;
  return opencode;
}

function recordSnapshot(label, sample) {
  if (!sample.ok) {
    console.log(`${label}: GET session HTTP ${sample.status} (opencode not recorded)`);
    console.log(clip(sample.body));
    return;
  }
  const opencode = snapshotOf(sample.json);
  if (!opencode) {
    console.log(`${label}: no opencode snapshot (allowed before release)`);
    return;
  }
  const count = Array.isArray(opencode.messages) ? opencode.messages.length : "not-an-array";
  console.log(`${label}: opencode snapshot present, messages=${count}`);
}

function fail(title, body) {
  console.error(title);
  console.error(clip(typeof body === "string" ? body : JSON.stringify(body)));
  process.exit(1);
}

function clip(text) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > 500 ? `${value.slice(0, 500)}…` : value;
}

async function timedJson(method, path, body) {
  const started = performance.now();
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers: {
        cookie,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    const ms = Math.round(performance.now() - started);
    return {
      ok: false,
      status: 0,
      ms,
      body: error instanceof Error ? error.message : String(error),
      json: null,
    };
  }
  const text = await response.text();
  const ms = Math.round(performance.now() - started);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return {
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    ms,
    body: text,
    json,
  };
}

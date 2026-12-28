#!/usr/bin/env node
/**
 * Machine smoke for billing + OpenCode control-plane gates on Daily.
 * Run after: docker-up-local with AGENT_RUNTIME=opencode and COMPOSE_PROFILES=opencode.
 * Usage: node scripts/accept-billing-opencode-smoke.mjs
 */
import { spawnSync } from "node:child_process";

const base = process.env.ACCEPT_BASE_URL || "http://127.0.0.1:3000";
const api = process.env.ACCEPT_API_URL || "http://127.0.0.1:8787";

async function get(url, headers = {}) {
  const res = await fetch(url, { headers, redirect: "manual" });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text.slice(0, 200); }
  return { status: res.status, body };
}

const rows = [];
function record(id, ok, note) {
  rows.push({ id, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"} ${id} — ${note}`);
}

// Transitional Daily still serves the Next login shell at `/` (I7 retires it).
// Accept 200 or a redirect into /login|/api/auth — never a 5xx or empty hang.
const home = await get(`${base}/`);
const homeOk =
  home.status === 200 ||
  home.status === 302 ||
  home.status === 307;
record("E01", homeOk, `home ${home.status}`);

const health = await get(`${api}/health`);
record("API-health", health.status === 200 && health.body?.ok === true, JSON.stringify(health.body));

// Control-plane config via same-origin gateway (anonymous must be 401, not Next 404).
const runtimeConfigAnon = await get(`${base}/api/agent-runtime/config`);
record(
  "E03-anon",
  runtimeConfigAnon.status === 401 && runtimeConfigAnon.body?.error === "Unauthorized",
  `runtime config anon ${runtimeConfigAnon.status}`,
);

// The Next-era /api/billing/usage route went away with the cutover (e49ae1df); any
// signed-in product route answers the same question: no session, no user data.
const usageAnon = await get(`${base}/api/workspaces`);
record("#6-anon", usageAnon.status === 401 || usageAnon.status === 403, `workspaces anon ${usageAnon.status}`);

const usageIsk = await get(`${base}/api/workspaces`, { authorization: "Bearer isk_accept_probe" });
record("#6-isk", usageIsk.status === 401 || usageIsk.status === 403, `workspaces isk_ ${usageIsk.status}`);

const settingsAnon = await get(`${base}/api/settings`);
record("S04", settingsAnon.status === 401, `settings anon ${settingsAnon.status}`);

const failed = rows.filter((r) => !r.ok);
console.log(`\n${rows.length - failed.length}/${rows.length} passed`);
process.exit(failed.length ? 1 : 0);

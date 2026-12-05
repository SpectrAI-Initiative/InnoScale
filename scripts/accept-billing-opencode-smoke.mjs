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

const home = await get(`${base}/`);
record("E01", home.status === 200, `home ${home.status}`);

const health = await get(`${api}/health`);
record("API-health", health.status === 200 && health.body?.ok === true, JSON.stringify(health.body));

const usageAnon = await get(`${base}/api/billing/usage`);
record("#6-anon", usageAnon.status === 401 || usageAnon.status === 403, `usage anon ${usageAnon.status}`);

const usageIsk = await get(`${base}/api/billing/usage`, { authorization: "Bearer isk_accept_probe" });
record("#6-isk", usageIsk.status === 401 || usageIsk.status === 403, `usage isk_ ${usageIsk.status}`);

const settingsAnon = await get(`${base}/api/settings`);
record("S04", settingsAnon.status === 401, `settings anon ${settingsAnon.status}`);

const failed = rows.filter((r) => !r.ok);
console.log(`\n${rows.length - failed.length}/${rows.length} passed`);
process.exit(failed.length ? 1 : 0);

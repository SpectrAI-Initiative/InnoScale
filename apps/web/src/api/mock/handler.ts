/**
 * Mock of the control plane for developing without a backend (VITE_API_MOCK=1).
 *
 * It is served by the Vite dev server as a middleware and never reaches a
 * production bundle. Three groups of routes:
 *   - existing product APIs (/api/auth, /api/workspaces, agent sessions, ...),
 *     enough for the shell to run;
 *   - the reserved Agent runtime endpoints, driven by the mock scenario
 *     so every state the Agent area can show can be reached on purpose;
 *   - the Agent Gateway (/api/opencode/*), played by ./opencode-gateway.ts.
 *
 * Environment-agnostic on purpose: tests call `handle` directly and drive the
 * clock through the scheduler.
 */
import type { AgentSessionList } from "@/lib/agent/agent-history-client";
import type { Workspace } from "@/types";
// The manifest shapes live next to the build that produces them, so the mock and the build cannot disagree.
import { standInManifests } from "../../../mock-app/manifests.mjs";
// A value import, so by a relative path: this file is also bundled into the dev server's config, where `@/` is not resolved.
import { resolveSafeRedirectPath } from "../../lib/auth/redirect-policy";
import {
  MOCK_RUNTIME_PIN,
  MOCK_USER,
  MOCK_WORKSPACE,
  MOCK_WORKSPACE_ROOTS,
  mockAgentSessionList,
  mockAuthMe,
} from "./fixtures";
import { randomId } from "./ids";
import { createMockGateway, type GatewayAccess, type MockMessage } from "./opencode-gateway";
import { realScheduler, type MockScheduler } from "./scheduler";
import {
  MOCK_TIMING,
  parseMockAppFormat,
  parseMockScenario,
  type MockAppFormat,
  type MockScenario,
} from "./scenarios";
import type { MockRequest, MockResponse } from "./types";
import { decodeLenient } from "./url";

export {
  MOCK_APP_COOKIE,
  MOCK_APP_FORMATS,
  MOCK_SCENARIO_COOKIE,
  MOCK_SCENARIOS,
  MOCK_TIMING,
  parseMockAppFormat,
  parseMockScenario,
} from "./scenarios";
export type { MockAppFormat, MockRequest, MockResponse, MockScenario };

/** Pin whose App build reports another pin, for the pin-mismatch scenario. */
const MISMATCH_PIN = "mock-v2";
/** Pin that has no App build, for the app-missing scenario (the state before the Runtime owner publishes one). */
const MISSING_PIN = "unpublished-pin";
/** How long ago the account fell into arrears in the mock, so the card has a duration to show. */
const ARREARS_MS = (2 * 24 + 7) * 60 * 60 * 1000;

const JSON_TYPE = "application/json";
const DEFAULT_LATENCY_MS = 120;

/** Paths that answer even when the mock session has expired. */
const PUBLIC_API_PATHS = new Set(["/api/auth/me", "/api/auth/logout", "/api/auth/oidc/start", "/api/auth/oidc/config", "/api/mock/control", "/api/mock/state"]);

interface MockOptions {
  /** A fixed scenario, or a function read on every request (the dev server reads a cookie). */
  scenario?: MockScenario | (() => unknown);
  /** Which stand-in App build the manifest points at; a function for the dev server's cookie. */
  appFormat?: MockAppFormat | (() => unknown);
  /** Latency so loading states are visible. Zero in tests. */
  latencyMs?: number;
  /** Injectable for tests. */
  now?: () => number;
  /** Injectable for tests. */
  scheduler?: MockScheduler;
}

function json(status: number, body: unknown): MockResponse {
  return { status, headers: { "Content-Type": JSON_TYPE }, body };
}

function redirect(location: string): MockResponse {
  return { status: 302, headers: { Location: location } };
}

function error(status: number, message: string, code?: string, extra: Record<string, unknown> = {}): MockResponse {
  return json(status, code ? { error: message, code, ...extra } : { error: message, ...extra });
}

type Params = Record<string, string>;
type Handler = (params: Params, request: MockRequest) => MockResponse;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

function compile(method: string, path: string, handler: Handler): Route {
  const keys: string[] = [];
  const source = path.replace(/:[A-Za-z]+/g, (match) => {
    keys.push(match.slice(1));
    return "([^/]+)";
  });
  return { method, pattern: new RegExp(`^${source}$`), keys, handler };
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** Keycloak's login form, reduced to one button: submitting signs the mock user in and returns to `next`. */
function keycloakLoginPage(next: string): MockResponse {
  // The state travels in hidden fields: a GET form replaces the query of its action, so it cannot ride in the URL.
  const body = `<!doctype html>
<html lang="zh">
  <head>
    <meta charset="utf-8" />
    <title>InnoScale · 登录</title>
    <style>
      body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f5f4;font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1c1917}
      main{width:100%;max-width:360px;padding:32px;background:#fff;border:1px solid #e7e5e4;border-radius:12px;box-shadow:0 1px 2px rgb(0 0 0 / .05)}
      h1{margin:0 0 4px;font-size:18px} p{margin:0 0 20px;color:#57534e;font-size:13px}
      small{display:block;margin-top:16px;color:#a8a29e;font-size:11px}
      button{width:100%;padding:10px 12px;border:0;border-radius:8px;background:#ea580c;color:#fff;font:inherit;font-weight:600;cursor:pointer}
    </style>
  </head>
  <body>
    <main>
      <h1>登录 InnoScale</h1>
      <p>单点登录会话已结束，请重新登录。</p>
      <form method="get" action="/api/auth/oidc/start">
        <input type="hidden" name="login" value="1" />
        <input type="hidden" name="next" value="${escapeHtml(next)}" />
        <button type="submit">登录</button>
      </form>
      <small>这是 Keycloak 登录页的 mock：真实环境里这里是 Keycloak 的登录表单。</small>
    </main>
  </body>
</html>
`;
  return { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }, body };
}

export function createMockApi(options: MockOptions = {}) {
  let overrideScenario: MockScenario | null = null;
  const scenarioOf = () =>
    overrideScenario ?? parseMockScenario(typeof options.scenario === "function" ? options.scenario() : options.scenario);
  const appFormatOf = () =>
    parseMockAppFormat(typeof options.appFormat === "function" ? options.appFormat() : options.appFormat);
  const now = options.now ?? (() => Date.now());
  const scheduler = options.scheduler ?? realScheduler;
  const latencyMs = options.latencyMs ?? DEFAULT_LATENCY_MS;

  let signedIn = true;
  /** Stands in for Keycloak's SSO session: alive until the user signs out, so a renewed app session needs no login form. */
  let ssoAlive = true;
  /** Who the mock session belongs to; `set_user` switches it (U45: account switch in one browser). */
  let currentUser = MOCK_USER;
  /** Agent History (COS) answers 503 while true (U56). */
  let historyDown = false;
  /** Checkpoint gate rejects DELETE while true (U55 / U59). */
  let checkpointFail = false;
  let checkpointFailCode = "sandbox_checkpoint_failed";
  /** AGS snapshot quota simulation (U59). Off unless enabled via set_snapshot_quota. */
  let snapshotQuotaEnabled = false;
  let mockSnapshotLimit = 10;
  const mockSnapshots: Array<{ id: string; name: string; sessionId: string | null; createdAt: number; foreign: boolean }> = [];
  let snapshotSeq = 0;
  /** Optional skills exposed via GET /api/skills (U53). */
  let mockSkills: unknown[] = [];
  /** Balance exhausted mid-session (U47). */
  let billingExhausted = false;
  /** Ends the mock sign-in for the session-expiry scenario. */
  let sessionTimer: unknown = null;
  const workspaces = new Map<string, Workspace>([[MOCK_WORKSPACE.id, { ...MOCK_WORKSPACE }]]);
  const agentLists = new Map<string, AgentSessionList>([
    [MOCK_WORKSPACE.id, mockAgentSessionList()],
  ]);
  const researchSessions = new Map<string, { id: string; title: string; status: string; workspaceId: string }>();
  /** Product sessions the user continued in the "cold" scenario and therefore have a sandbox again. */
  const continued = new Set<string>();
  /** Product sessions without a sandbox for a reason other than the "cold" scenario (recycled). */
  const coldSessions = new Set<string>();
  /** Product sessions whose sandbox is being prepared, with the mock time it is ready at. */
  const startingUntil = new Map<string, number>();
  /** Product sessions Billing suspended. */
  const suspended = new Set<string>();
  /** Product sessions that already became ready once, so midway scenarios arm only once. */
  const armed = new Set<string>();
  /** Product sessions whose sandbox is up, which is what lets the Gateway forward to them. */
  const running = new Set<string>();
  /** Last active timestamp per session (for LRU quota_yield ordering). */
  const lastActiveAt = new Map<string, number>();
  /** Explicit busy overrides (plus live gateway runs) for U3/U18 testing. */
  const forcedBusy = new Set<string>();
  /** Sessions marked as degraded restore (U54). */
  const degradedSessions = new Set<string>();
  /** COS L1 transcript backups (updated on release / quota_yield / mock control). */
  const cosTranscripts = new Map<string, MockMessage[]>();
  /** Sandbox metadata per session for GET /api/sandbox/me and U2/U5/U7/U10/U12/U14 assertions. */
  const sandboxRecords = new Map<string, {
    sandboxId: string;
    sessionId: string;
    userId: string;
    credentialKeyId: string;
    status: "bound" | "busy" | "paused" | "terminated";
    status_detail: string | null;
    last_checkpoint_id: string | null;
    releaseReason: string | null;
  }>();
  /** Audit log for Selenium assertions (ensure count = 0 on cold open / billing refusal, quota_yield events). */
  const auditEvents: Array<{ type: string; sessionId: string; detail?: string }> = [];
  let ensureCount = 0;
  let newSessionsCold = false;
  let quotaPolicy: "legacy" | "dynamic" = "legacy";
  let startMsOverride: number | null = null;
  let platformRefusal: "capacity" | "circuit_open" | "disabled" | "timeout" | null = null;
  let relayKeyGeneration = 1;
  let sandboxSeq = 0;
  /** Timers the running scenario has not fired yet, so a switch can cancel them. */
  const storyTimers = new Set<unknown>();
  let activeScenario = scenarioOf();

  const isCold = (sessionId: string) => {
    if (scenarioOf() === "cold") return !continued.has(sessionId);
    if (coldSessions.has(sessionId)) return true;
    if (newSessionsCold && !continued.has(sessionId) && !running.has(sessionId) && !startingUntil.has(sessionId)) {
      return true;
    }
    return false;
  };

  /** A timer of the scenario's story, as opposed to the Gateway's own conversation steps. */
  function later(ms: number, callback: () => void): unknown {
    const fire = () => {
      storyTimers.delete(handle);
      callback();
    };
    const handle = scheduler.setTimeout(fire, ms);
    storyTimers.add(handle);
    return handle;
  }

  /** Lists are kept per user; the demo user keeps the historical per-workspace key. */
  function listKey(workspaceId: string): string {
    return currentUser.id === MOCK_USER.id ? workspaceId : `${currentUser.id}:${workspaceId}`;
  }

  function list(workspaceId: string): AgentSessionList {
    const key = listKey(workspaceId);
    let value = agentLists.get(key);
    if (!value) {
      if (currentUser.id === MOCK_USER.id) {
        value = { sessions: [], activeSessionId: "", migratable: true };
      } else {
        // Another account starts with one session of its own, nothing of the demo user's.
        const timestamp = new Date(now()).toISOString();
        const first = { id: `ses_${currentUser.id}_1`, name: "新对话", createdAt: timestamp, updatedAt: timestamp, messageCount: 0 };
        value = { sessions: [first], activeSessionId: first.id, migratable: false };
      }
      agentLists.set(key, value);
    }
    return value;
  }

  /** The control plane answers 403 for a session that is not in the caller's workspace list (deleted, foreign). */
  function knownSession(workspaceId: string, sessionId: string): boolean {
    return list(workspaceId).sessions.some((item) => item.id === sessionId);
  }

  function nextSessionName(sessions: Array<{ name: string }>): string {
    let max = 0;
    for (const item of sessions) {
      const match = item.name.match(/^Agent (\d+)$/);
      if (match) max = Math.max(max, Number.parseInt(match[1], 10));
    }
    return `Agent ${max + 1}`;
  }

  // ---- Agent Gateway -------------------------------------------------------------------

  function billingBody(status: "insufficient" | "suspended"): Record<string, unknown> {
    const at = now();
    return {
      error: status === "suspended" ? "Billing suspended the account: payment overdue" : "Billing rejected the request: insufficient compute balance",
      code: "billing_rejected",
      billing: {
        status,
        reason: status === "suspended" ? "overdue" : "insufficient_balance",
        balance: status === "suspended" ? "-12.40" : "0.00",
        currency: "CNY",
        since: new Date(at - (status === "suspended" ? ARREARS_MS : 60 * 60 * 1000)).toISOString(),
        retainedUntil: new Date(at + 28 * 24 * 60 * 60 * 1000).toISOString(),
        rechargeUrl: "/workspace/ws_demo?view=settings",
      },
    };
  }

  function quotaBody(active?: Array<{ productSessionId: string; name: string }>): Record<string, unknown> {
    return {
      error: "Sandbox quota exceeded: at most 2 concurrent sandboxes per user",
      code: "quota_exceeded",
      quota: {
        limit: 2,
        active: active ?? [
          { productSessionId: "ses_demo_1", name: "Agent 1" },
          { productSessionId: "ses_demo_2", name: "Agent 2" },
        ],
      },
    };
  }

  function sessionNameById(sessionId: string): string {
    for (const entry of agentLists.values()) {
      const hit = entry.sessions.find((s) => s.id === sessionId);
      if (hit) return hit.name;
    }
    return sessionId;
  }

  function ownerForSession(sessionId: string): string {
    for (const [key, entry] of agentLists.entries()) {
      if (!entry.sessions.some((s) => s.id === sessionId)) continue;
      const sep = key.indexOf(":");
      return sep >= 0 ? key.slice(0, sep) : MOCK_USER.id;
    }
    return currentUser.id;
  }

  function isSessionBusy(sessionId: string): boolean {
    return forcedBusy.has(sessionId) || gateway.isBusy(`oc_${sessionId}`);
  }

  function exportCos(sessionId: string): void {
    const snap = gateway.snapshot(`oc_${sessionId}`);
    if (snap.length > 0) {
      cosTranscripts.set(sessionId, snap);
    }
  }

  function purgeOwnedSnapshots(sessionId: string): void {
    if (!snapshotQuotaEnabled) return;
    const removedIds: string[] = [];
    for (let i = mockSnapshots.length - 1; i >= 0; i -= 1) {
      const snap = mockSnapshots[i];
      if (!snap.foreign && snap.sessionId === sessionId) {
        removedIds.push(snap.id);
        mockSnapshots.splice(i, 1);
      }
    }
    if (removedIds.length > 0) {
      auditEvents.push({ type: "snapshot_purged", sessionId, detail: removedIds.join(",") });
    }
  }

  function releaseSandboxInternal(sessionId: string, reason: string, pause = false):
    | { ok: true; sandboxId: string; checkpointId: string }
    | { ok: false; status: 409; code: "sandbox_snapshot_quota_exceeded"; message: string } {
    if (snapshotQuotaEnabled) {
      if (reason === "session_closed") {
        // U59: deleting/closing skips creating a new cloud snapshot and frees any existing owned snapshot.
        purgeOwnedSnapshots(sessionId);
      } else {
        purgeOwnedSnapshots(sessionId);
        while (mockSnapshots.length >= mockSnapshotLimit) {
          let oldestIdx = -1;
          for (let i = 0; i < mockSnapshots.length; i += 1) {
            if (mockSnapshots[i].foreign) continue;
            if (oldestIdx === -1 || mockSnapshots[i].createdAt < mockSnapshots[oldestIdx].createdAt) {
              oldestIdx = i;
            }
          }
          if (oldestIdx === -1) {
            auditEvents.push({
              type: "snapshot_quota_exceeded",
              sessionId,
              detail: `${mockSnapshots.length}/${mockSnapshotLimit}`,
            });
            return {
              ok: false,
              status: 409,
              code: "sandbox_snapshot_quota_exceeded",
              message: "Account AGS snapshot quota exceeded and no evictable InnoScale snapshots remain",
            };
          }
          const [victim] = mockSnapshots.splice(oldestIdx, 1);
          auditEvents.push({ type: "snapshot_evicted_lru", sessionId: victim.sessionId ?? "", detail: victim.id });
          if (victim.sessionId) {
            degradedSessions.add(victim.sessionId);
            const victimRec = sandboxRecords.get(victim.sessionId);
            if (victimRec) {
              victimRec.status_detail = "restore_degraded: snapshot evicted by LRU";
            }
          }
        }
        const snap = {
          id: `snap_${++snapshotSeq}`,
          name: `innoscale-${sessionId}-${now()}`,
          sessionId,
          createdAt: now(),
          foreign: false,
        };
        mockSnapshots.push(snap);
        auditEvents.push({ type: "snapshot_created", sessionId, detail: snap.id });
      }
    }

    exportCos(sessionId);
    const existing = sandboxRecords.get(sessionId);
    const sandboxId = existing?.sandboxId ?? `sbx_${++sandboxSeq}`;
    const checkpointId = `chk_${sessionId}_${sandboxSeq}`;
    sandboxRecords.set(sessionId, {
      sandboxId,
      sessionId,
      userId: existing?.userId ?? ownerForSession(sessionId),
      credentialKeyId: existing?.credentialKeyId ?? `rk_v${relayKeyGeneration}`,
      status: pause ? "paused" : "terminated",
      status_detail: existing?.status_detail ?? null,
      last_checkpoint_id: checkpointId,
      releaseReason: reason,
    });
    forcedBusy.delete(sessionId);
    running.delete(sessionId);
    continued.delete(sessionId);
    startingUntil.delete(sessionId);
    coldSessions.add(sessionId);
    auditEvents.push({ type: pause ? "paused" : "released", sessionId, detail: reason });
    return { ok: true, sandboxId, checkpointId };
  }

  /** The Gateway checks cookie, Billing and the session mapping before forwarding anything. */
  const gatewayAccess = (sessionId: string | null): GatewayAccess => {
    if (!signedIn) return { allowed: false, status: 401, body: { error: "Unauthorized" } };
    if (scenarioOf() === "gateway-down") return { allowed: false, hangup: true };
    if (billingExhausted || scenarioOf() === "billing") return { allowed: false, status: 402, body: billingBody("insufficient") };
    const productSessionId = sessionId?.replace(/^oc_/, "") ?? null;
    // Billing is the user's state: once any session is suspended, health answers for the account too.
    const accountSuspended = suspended.size > 0;
    if ((productSessionId && suspended.has(productSessionId)) || (!productSessionId && accountSuspended)) {
      return { allowed: false, status: 402, body: billingBody("suspended") };
    }
    // Only a session that has (or is getting) a sandbox has an OpenCode server behind the Gateway.
    if (productSessionId && (!running.has(productSessionId) || isCold(productSessionId))) {
      return { allowed: false, status: 503, body: { error: "No running sandbox for this session", code: "runtime_unavailable" } };
    }
    return { allowed: true };
  };
  const gateway = createMockGateway({ now, scheduler, access: gatewayAccess });

  // ---- Agent runtime (contract with the control plane) ---------------------------------

  function runtimePinOf(scenario: MockScenario): string {
    if (scenario === "pin-mismatch") return MISMATCH_PIN;
    if (scenario === "app-missing") return MISSING_PIN;
    return MOCK_RUNTIME_PIN;
  }

  function runtimeBody(sessionId: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
    const isReadyState = patch.state === undefined || patch.state === "ready";
    const isDegraded =
      isReadyState &&
      (degradedSessions.has(sessionId) ||
        sandboxRecords.get(sessionId)?.status_detail?.startsWith("restore_degraded:") === true);
    return {
      productSessionId: sessionId,
      opencodeSessionId: `oc_${sessionId}`,
      runtimePin: runtimePinOf(scenarioOf()),
      gatewayBaseUrl: "/api/opencode",
      state: "ready",
      progress: null,
      error: null,
      ...(isDegraded ? { degraded: true } : {}),
      ...patch,
    };
  }

  /** Arms the mock session clock once; a stale handle keeps it from re-arming until the next sign-in. */
  function armSessionExpiry(): void {
    if (sessionTimer !== null || scenarioOf() !== "session-expiry") return;
    sessionTimer = later(MOCK_TIMING.sessionExpiryMs, () => {
      signedIn = false;
      // The Gateway drops the browser's connections when the session dies.
      gateway.stopAll();
    });
  }

  /** Disarms the mock session clock; the next sign-in arms it again. */
  function stopSessionExpiry(): void {
    if (sessionTimer === null) return;
    scheduler.clearTimeout(sessionTimer);
    storyTimers.delete(sessionTimer);
    sessionTimer = null;
  }

  function signIn(): void {
    signedIn = true;
    stopSessionExpiry();
    armSessionExpiry();
  }

  /**
   * A switch of scenario starts the new story from the beginning: nothing the
   * previous one suspended, recycled or armed carries over, and open event
   * streams end so the App meets the new Gateway state. The sandboxes that
   * are up stay up, as they would in the real deployment: a page that is still
   * open must find its session again once the Gateway answers.
   */
  function switchScenario(scenario: MockScenario): void {
    activeScenario = scenario;
    for (const handle of storyTimers) scheduler.clearTimeout(handle);
    storyTimers.clear();
    stopSessionExpiry();
    armed.clear();
    suspended.clear();
    coldSessions.clear();
    continued.clear();
    startingUntil.clear();
    gateway.stopAll();
    signIn();
  }

  /** Scenarios that change state while the App is mounted arm themselves the first time a session is ready. */
  function becameReady(sessionId: string): void {
    running.add(sessionId);
    lastActiveAt.set(sessionId, now());
    const existing = sandboxRecords.get(sessionId);
    if (!existing || existing.status === "terminated" || existing.status === "paused") {
      sandboxRecords.set(sessionId, {
        sandboxId: `sbx_${++sandboxSeq}`,
        sessionId,
        userId: existing?.userId ?? ownerForSession(sessionId),
        credentialKeyId: `rk_v${relayKeyGeneration}`,
        status: "bound",
        status_detail: existing?.status_detail ?? null,
        last_checkpoint_id: existing?.last_checkpoint_id ?? null,
        releaseReason: null,
      });
    }
    if (armed.has(sessionId)) return;
    armed.add(sessionId);
    const scenario = scenarioOf();
    if (scenario === "billing-midway") {
      later(MOCK_TIMING.billingMidwayMs, () => {
        suspended.add(sessionId);
        gateway.stopAll();
      });
    }
    if (scenario === "sandbox-recycled") {
      later(MOCK_TIMING.recycleMs, () => {
        coldSessions.add(sessionId);
        startingUntil.delete(sessionId);
        running.delete(sessionId);
        gateway.stopAll();
      });
    }
  }

  function startSandbox(sessionId: string): void {
    ensureCount += 1;
    auditEvents.push({ type: "ensure", sessionId });
    continued.add(sessionId);
    coldSessions.delete(sessionId);
    lastActiveAt.set(sessionId, now());
    startingUntil.set(sessionId, now() + (startMsOverride ?? MOCK_TIMING.startMs));
  }

  /** "ready" unless the sandbox is still being prepared or was never started. */
  function runtimeState(sessionId: string): "ready" | "restoring" | "cold" {
    if (isCold(sessionId)) return "cold";
    const doneAt = startingUntil.get(sessionId);
    if (doneAt === undefined) {
      becameReady(sessionId);
      return "ready";
    }
    if (now() < doneAt) return "restoring";
    startingUntil.delete(sessionId);
    becameReady(sessionId);
    return "ready";
  }

  function currentRuntime(sessionId: string): MockResponse {
    const state = runtimeState(sessionId);
    if (state === "cold") return json(200, runtimeBody(sessionId, { state: "cold", opencodeSessionId: null }));
    if (state === "restoring") {
      return json(200, runtimeBody(sessionId, { state: "restoring", opencodeSessionId: null, progress: "正在从云端历史恢复会话…" }));
    }
    return json(200, runtimeBody(sessionId));
  }

  function startingResponse(sessionId: string): MockResponse {
    return json(202, runtimeBody(sessionId, { state: "starting", opencodeSessionId: null, progress: "正在创建沙箱…" }));
  }

  /** Billing is checked before anything else, as the control plane does before it calls the Broker. */
  function billingRefusal(sessionId: string): MockResponse | null {
    if (suspended.has(sessionId)) return json(402, billingBody("suspended"));
    if (billingExhausted || scenarioOf() === "billing") return json(402, billingBody("insufficient"));
    return null;
  }

  function runtimeGet(sessionId: string): MockResponse {
    const refused = billingRefusal(sessionId);
    if (refused) return refused;
    switch (scenarioOf()) {
      case "quota":
        return json(429, quotaBody());
      case "forbidden":
        return error(403, "Session does not belong to this workspace", "forbidden");
      case "unavailable":
        return error(404, "Not Found");
      case "failed":
        return json(200, runtimeBody(sessionId, { state: "failed", opencodeSessionId: null, error: "sandbox create failed: no capacity in the selected region" }));
      default:
        return currentRuntime(sessionId);
    }
  }

  function runtimePost(sessionId: string, intent: unknown): MockResponse {
    const wantsSandbox = intent === "continue";
    if (suspended.has(sessionId)) {
      // "Continue" after a suspension stands for "the user settled Billing": the sandbox is restored.
      if (!wantsSandbox) return json(402, billingBody("suspended"));
      suspended.delete(sessionId);
      startSandbox(sessionId);
      return startingResponse(sessionId);
    }
    switch (scenarioOf()) {
      case "billing":
        return json(402, billingBody("insufficient"));
      case "quota":
        return json(429, quotaBody());
      case "forbidden":
        return error(403, "Session does not belong to this workspace", "forbidden");
      case "failed":
        return error(500, "sandbox create failed: no capacity in the selected region");
      case "unavailable":
        return error(404, "Not Found");
      default:
        if (isCold(sessionId)) {
          if (!wantsSandbox) return json(200, runtimeBody(sessionId, { state: "cold", opencodeSessionId: null }));
          if (platformRefusal === "capacity") {
            auditEvents.push({ type: "platform_refused", sessionId, detail: "sandbox_capacity" });
            return error(503, "No sandbox capacity is available right now. Try again shortly.", "sandbox_capacity");
          }
          if (platformRefusal === "circuit_open") {
            auditEvents.push({ type: "platform_refused", sessionId, detail: "sandbox_circuit_open" });
            return error(
              503,
              "Sandbox creation is temporarily paused after repeated failures. Try again shortly.",
              "sandbox_circuit_open",
              { retryAfterSec: 30 },
            );
          }
          if (platformRefusal === "disabled") {
            auditEvents.push({ type: "platform_refused", sessionId, detail: "sandbox_disabled" });
            return error(503, "Agent sandboxes are disabled on this deployment", "sandbox_disabled");
          }
          if (platformRefusal === "timeout") {
            auditEvents.push({ type: "platform_refused", sessionId, detail: "timeout" });
            return error(504, "Sandbox creation timed out before becoming ready", "timeout");
          }
          if (quotaPolicy === "dynamic") {
            const activeIds = [...new Set([...running, ...startingUntil.keys()])].filter((id) => id !== sessionId);
            if (activeIds.length >= 2) {
              const busyIds = activeIds.filter((id) => isSessionBusy(id) || startingUntil.has(id));
              const idleIds = activeIds
                .filter((id) => !isSessionBusy(id) && !startingUntil.has(id))
                .sort((a, b) => (lastActiveAt.get(a) ?? 0) - (lastActiveAt.get(b) ?? 0));
              const needed = activeIds.length - 1;
              if (idleIds.length < needed) {
                auditEvents.push({ type: "quota_rejected", sessionId });
                return json(
                  429,
                  quotaBody(busyIds.map((id) => ({ productSessionId: id, name: sessionNameById(id) }))),
                );
              }
              for (const victim of idleIds.slice(0, needed)) {
                const yielded = releaseSandboxInternal(victim, "quota_yield", true);
                if (!yielded.ok) return error(yielded.status, yielded.message, yielded.code);
              }
            }
          }
          startSandbox(sessionId);
          return startingResponse(sessionId);
        }
        return currentRuntime(sessionId);
    }
  }

  /** The manifest of the stand-in build, in the format this browser asked for (`?app=`). */
  function appManifest(pinId: string): Record<string, unknown> {
    const [page, module] = standInManifests(pinId);
    const [, manifest] = appFormatOf() === "module" ? module : page;
    return manifest;
  }

  // ---- Routes --------------------------------------------------------------------------

  const collection = "/api/workspaces/:workspaceId/agent-sessions";

  const routes: Route[] = [
    compile("GET", "/api/auth/me", () => {
      if (!signedIn) return error(401, "Unauthorized");
      return json(200, { ...mockAuthMe(), user: currentUser });
    }),
    compile("POST", "/api/auth/logout", () => {
      signedIn = false;
      ssoAlive = false;
      stopSessionExpiry();
      // An App that is still open loses its stream, as it would when the session really ends.
      gateway.stopAll();
      return json(200, {});
    }),
    // Stands in for Keycloak. With the SSO session still alive, signing in is a
    // redirect the user does not see; after a logout Keycloak shows its form.
    compile("GET", "/api/auth/oidc/start", (_params, request) => {
      // Same rule as the Next proxy: only a safe in-app path, and the workspace list otherwise.
      const next = resolveSafeRedirectPath(request.query.get("next"), "/");
      if (!ssoAlive && request.query.get("login") !== "1") return keycloakLoginPage(next);
      ssoAlive = true;
      signIn();
      return redirect(next);
    }),
    compile("GET", "/api/auth/oidc/config", () => json(200, { enabled: true, managed: true })),
    compile("GET", "/api/admin/users", () => json(200, { users: [MOCK_USER], singleAdmin: true })),
    compile("PATCH", "/api/admin/users", () => json(200, { ok: true })),
    compile("DELETE", "/api/admin/users", () => json(200, { ok: true })),
    compile("GET", "/api/settings", () =>
      json(200, { workspaceRoots: MOCK_WORKSPACE_ROOTS, defaultBrowsePath: MOCK_WORKSPACE_ROOTS[0] })),
    compile("GET", "/api/workspaces", () => json(200, [...workspaces.values()])),
    compile("POST", "/api/workspaces", (_params, request) => {
      const body = (request.body ?? {}) as { name?: string; folderPath?: string };
      const name = body.name?.trim();
      if (!name || !body.folderPath) return error(400, "name and folderPath are required");
      const workspace: Workspace = { ...MOCK_WORKSPACE, id: randomId("ws"), name, folderPath: body.folderPath };
      workspaces.set(workspace.id, workspace);
      return json(201, workspace);
    }),
    compile("PATCH", "/api/workspaces/:id", (params, request) => {
      const workspace = workspaces.get(params.id);
      if (!workspace) return error(404, "Workspace not found");
      const body = (request.body ?? {}) as { name?: string };
      if (typeof body.name === "string" && body.name.trim()) workspace.name = body.name.trim();
      return json(200, workspace);
    }),
    compile("DELETE", "/api/workspaces/:id", (params) => {
      if (!workspaces.has(params.id)) return error(404, "Workspace not found");
      for (const [key, entry] of [...agentLists.entries()]) {
        if (key !== params.id && !key.endsWith(`:${params.id}`)) continue;
        for (const session of entry.sessions) {
          const rec = sandboxRecords.get(session.id);
          if (running.has(session.id) || startingUntil.has(session.id) || rec?.status === "paused") {
            releaseSandboxInternal(session.id, "session_closed", false);
          } else {
            purgeOwnedSnapshots(session.id);
          }
          cosTranscripts.delete(session.id);
        }
        agentLists.delete(key);
      }
      workspaces.delete(params.id);
      return json(200, { ok: true });
    }),
    compile("GET", "/api/workspaces/:id", (params) => {
      const workspace = workspaces.get(params.id);
      return workspace ? json(200, { ...workspace, sourceCount: 0, noteCount: 0 }) : error(404, "Workspace not found");
    }),

    // Agent session index: same routes and shapes as the COS-backed handlers.
    compile("GET", collection, (params) => {
      if (historyDown) return error(503, "Agent History is unavailable", "history_unavailable");
      return json(200, list(params.workspaceId));
    }),
    compile("POST", collection, (params, request) => {
      const value = list(params.workspaceId);
      const body = (request.body ?? {}) as { name?: string };
      const timestamp = new Date(now()).toISOString();
      const created = {
        id: randomId("ses"),
        name: body.name?.trim() || nextSessionName(value.sessions),
        createdAt: timestamp,
        updatedAt: timestamp,
        messageCount: 0,
      };
      value.sessions = [...value.sessions, created];
      value.activeSessionId = created.id;
      return json(201, { session: created, sessions: value.sessions, activeSessionId: created.id });
    }),
    compile("PATCH", collection, (params, request) => {
      const value = list(params.workspaceId);
      const body = (request.body ?? {}) as { activeSessionId?: string };
      if (!value.sessions.some((item) => item.id === body.activeSessionId)) return error(400, "activeSessionId is required");
      value.activeSessionId = body.activeSessionId!;
      return json(200, { sessions: value.sessions, activeSessionId: value.activeSessionId });
    }),
    compile("POST", `${collection}/migrate`, (params) => json(200, { ...list(params.workspaceId), migrated: false })),
    compile("PATCH", `${collection}/:sessionId`, (params, request) => {
      const value = list(params.workspaceId);
      const target = value.sessions.find((item) => item.id === params.sessionId);
      if (!target) return error(404, "Session not found");
      const body = (request.body ?? {}) as { name?: string; model?: string; agentMode?: string; draft?: string };
      let changed = false;
      let touchedOrder = false;
      if (typeof body.name === "string" && body.name.trim()) {
        target.name = body.name.trim();
        changed = true;
        touchedOrder = true;
      }
      const targetRecord = target as unknown as Record<string, unknown>;
      if (typeof body.model === "string" && body.model.trim()) {
        targetRecord.model = body.model.trim();
        changed = true;
        touchedOrder = true;
      }
      if (typeof body.agentMode === "string" && body.agentMode.trim()) {
        targetRecord.agentMode = body.agentMode.trim();
        changed = true;
        touchedOrder = true;
      }
      if (typeof body.draft === "string") {
        const clipped = body.draft.slice(0, 16_000);
        if (clipped.trim()) targetRecord.draft = clipped;
        else delete targetRecord.draft;
        changed = true;
      }
      if (!changed) return error(400, "Nothing to update");
      if (touchedOrder) target.updatedAt = new Date(now()).toISOString();
      return json(200, { sessions: value.sessions, activeSessionId: value.activeSessionId });
    }),
    compile("DELETE", `${collection}/:sessionId`, (params) => {
      const value = list(params.workspaceId);
      if (value.sessions.length <= 1) return error(400, "Keep at least one session");
      if (checkpointFail) {
        return error(
          409,
          checkpointFailCode === "sandbox_snapshot_quota_exceeded"
            ? "Account AGS snapshot quota exceeded and no evictable InnoScale snapshots remain"
            : "Could not save sandbox checkpoint",
          checkpointFailCode,
        );
      }
      const rec = sandboxRecords.get(params.sessionId);
      if (running.has(params.sessionId) || startingUntil.has(params.sessionId) || rec?.status === "paused") {
        releaseSandboxInternal(params.sessionId, "session_closed", false);
      } else {
        purgeOwnedSnapshots(params.sessionId);
      }
      cosTranscripts.delete(params.sessionId);
      value.sessions = value.sessions.filter((item) => item.id !== params.sessionId);
      if (value.activeSessionId === params.sessionId) value.activeSessionId = value.sessions[0].id;
      return json(200, { sessions: value.sessions, activeSessionId: value.activeSessionId });
    }),
    compile("GET", `${collection}/:sessionId`, (params) => {
      const value = list(params.workspaceId);
      const target = value.sessions.find((item) => item.id === params.sessionId);
      if (!target) return error(404, "Session not found");
      const cosMessages = cosTranscripts.get(params.sessionId)
        ?? (params.sessionId === "ses_demo_1" || params.sessionId === "ses_demo_2"
          ? gateway.snapshot(`oc_${params.sessionId}`)
          : []);
      return json(200, {
        session: target,
        messages: [],
        opencode: { messages: cosMessages },
      });
    }),
    compile("POST", "/api/sandbox/sessions/:sessionId/release", (params) => {
      const existing = sandboxRecords.get(params.sessionId);
      if (!existing || existing.userId !== currentUser.id) {
        return error(404, "Sandbox not found", "sandbox_not_found");
      }
      const released = releaseSandboxInternal(params.sessionId, "user", false);
      if (!released.ok) {
        return error(released.status, released.message, released.code);
      }
      return json(200, {
        ok: true,
        released: true,
        sandboxId: released.sandboxId,
        checkpointId: released.checkpointId,
        releaseReason: "user",
      });
    }),
    compile("GET", "/api/sandbox/me", () => {
      const listOut = [...sandboxRecords.values()]
        .filter((rec) => rec.userId === currentUser.id)
        .map((rec) => ({
          ...rec,
          status: isSessionBusy(rec.sessionId) && rec.status === "bound" ? "busy" : rec.status,
        }));
      return json(200, { sandboxes: listOut });
    }),
    compile("GET", "/api/mock/state", () =>
      json(200, {
        scenario: activeScenario,
        ensureCount,
        running: [...running],
        coldSessions: [...coldSessions],
        forcedBusy: [...forcedBusy],
        quotaPolicy,
        newSessionsCold,
        platformRefusal,
        relayKeyGeneration,
        auditEvents,
        sandboxes: [...sandboxRecords.values()],
        snapshotQuotaEnabled,
        snapshotLimit: mockSnapshotLimit,
        snapshots: [...mockSnapshots],
      }),
    ),
    compile("POST", "/api/mock/control", (_params, request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const action = String(body.action ?? "");
      if (action === "reset") {
        for (const handle of storyTimers) scheduler.clearTimeout(handle);
        storyTimers.clear();
        stopSessionExpiry();
        armed.clear();
        suspended.clear();
        coldSessions.clear();
        continued.clear();
        startingUntil.clear();
        running.clear();
        lastActiveAt.clear();
        forcedBusy.clear();
        degradedSessions.clear();
        cosTranscripts.clear();
        sandboxRecords.clear();
        auditEvents.length = 0;
        ensureCount = 0;
        platformRefusal = null;
        relayKeyGeneration = 1;
        sandboxSeq = 0;
        overrideScenario = null;
        gateway.resetAll();
        currentUser = MOCK_USER;
        historyDown = false;
        checkpointFail = false;
        checkpointFailCode = "sandbox_checkpoint_failed";
        snapshotQuotaEnabled = false;
        mockSnapshotLimit = 10;
        mockSnapshots.length = 0;
        snapshotSeq = 0;
        mockSkills = [];
        billingExhausted = false;
        ssoAlive = true;
        workspaces.clear();
        workspaces.set(MOCK_WORKSPACE.id, { ...MOCK_WORKSPACE });
        agentLists.clear();
        agentLists.set(MOCK_WORKSPACE.id, mockAgentSessionList());
        newSessionsCold = Boolean(body.newSessionsCold ?? false);
        quotaPolicy = body.quotaPolicy === "dynamic" ? "dynamic" : "legacy";
        startMsOverride = typeof body.startMs === "number" ? body.startMs : null;
        if (newSessionsCold) {
          coldSessions.add("ses_demo_1");
          coldSessions.add("ses_demo_2");
          coldSessions.add("ses_demo_3");
        }
        signIn();
        return json(200, { ok: true, reset: true });
      }
      if (action === "set_busy") {
        const sid = String(body.sessionId ?? "");
        if (body.busy) forcedBusy.add(sid);
        else forcedBusy.delete(sid);
        return json(200, { ok: true, forcedBusy: [...forcedBusy] });
      }
      if (action === "force_cold") {
        const sid = String(body.sessionId ?? "");
        const rec = releaseSandboxInternal(sid, String(body.reason ?? "idle_ttl"), Boolean(body.pause));
        if (!rec.ok) return error(rec.status, rec.message, rec.code);
        return json(200, { ok: true, sandboxId: rec.sandboxId, checkpointId: rec.checkpointId });
      }
      if (action === "seed_cos") {
        const sid = String(body.sessionId ?? "");
        const msgs = Array.isArray(body.messages) ? (body.messages as MockMessage[]) : [];
        const liveWindow = typeof body.liveWindowLimit === "number" ? body.liveWindowLimit : undefined;
        cosTranscripts.set(sid, structuredClone(msgs));
        gateway.seedTranscript(`oc_${sid}`, msgs, liveWindow);
        if (body.degraded) {
          const existing = sandboxRecords.get(sid);
          sandboxRecords.set(sid, {
            sandboxId: existing?.sandboxId ?? `sbx_${++sandboxSeq}`,
            sessionId: sid,
            userId: existing?.userId ?? ownerForSession(sid),
            credentialKeyId: existing?.credentialKeyId ?? `rk_v${relayKeyGeneration}`,
            status: existing?.status ?? "paused",
            status_detail: "restore_degraded: mock corrupted checkpoint",
            last_checkpoint_id: existing?.last_checkpoint_id ?? null,
            releaseReason: existing?.releaseReason ?? null,
          });
        }
        return json(200, { ok: true, count: msgs.length });
      }
      if (action === "set_live_window") {
        const sid = String(body.sessionId ?? "");
        const limit = typeof body.limit === "number" ? body.limit : undefined;
        gateway.setLiveWindowLimit(`oc_${sid}`, limit);
        return json(200, { ok: true });
      }
      if (action === "set_scenario") {
        overrideScenario = body.scenario ? parseMockScenario(body.scenario) : null;
        switchScenario(overrideScenario ?? scenarioOf());
        return json(200, { ok: true, scenario: activeScenario });
      }
      if (action === "set_user") {
        // A different account signs in to this browser (U45). The SSO session follows the new user.
        const id = String(body.id ?? MOCK_USER.id);
        currentUser = id === MOCK_USER.id
          ? MOCK_USER
          : { ...MOCK_USER, id, email: String(body.email ?? `${id}@innoscale.cn`), name: String(body.name ?? id) };
        ssoAlive = true;
        signIn();
        return json(200, { ok: true, user: currentUser });
      }
      if (action === "set_history_down") {
        historyDown = Boolean(body.down);
        return json(200, { ok: true, historyDown });
      }
      if (action === "expire_session") {
        // The app session ends under the user; Keycloak's SSO session stays, so a sign-in trip is silent (U44).
        signedIn = false;
        stopSessionExpiry();
        gateway.stopAll();
        return json(200, { ok: true });
      }
      if (action === "seed_sessions") {
        const wsId = String(body.workspaceId ?? MOCK_WORKSPACE.id);
        const count = Math.max(1, Math.min(200, Number(body.count ?? 50)));
        const baseNow = now();
        const seeded = Array.from({ length: count }, (_, idx) => {
          const id = `ses_bulk_${idx + 1}`;
          if (newSessionsCold) coldSessions.add(id);
          return {
            id,
            name: `Batch Session ${idx + 1}`,
            createdAt: new Date(baseNow - (count - idx) * 60_000).toISOString(),
            updatedAt: new Date(baseNow - idx * 1000).toISOString(),
            messageCount: 0,
          };
        });
        const key = currentUser.id === MOCK_USER.id ? wsId : `${currentUser.id}:${wsId}`;
        agentLists.set(key, { sessions: seeded, activeSessionId: seeded[0].id, migratable: false });
        return json(200, { ok: true, count: seeded.length, activeSessionId: seeded[0].id });
      }
      if (action === "suspend_session") {
        const sid = String(body.sessionId ?? "");
        if (!sid) return error(400, "sessionId is required");
        suspended.add(sid);
        if (running.has(sid) || startingUntil.has(sid)) {
          releaseSandboxInternal(sid, "billing_suspended", false);
        }
        gateway.stopAll();
        return json(200, { ok: true, sessionId: sid });
      }
      if (action === "exhaust_billing") {
        billingExhausted = body.exhausted === undefined ? true : Boolean(body.exhausted);
        if (billingExhausted) gateway.stopAll();
        return json(200, { ok: true, billingExhausted });
      }
      if (action === "set_skills") {
        mockSkills = Array.isArray(body.skills) ? body.skills : [];
        return json(200, { ok: true, count: mockSkills.length });
      }
      if (action === "set_checkpoint_fail") {
        checkpointFail = Boolean(body.fail);
        checkpointFailCode = typeof body.code === "string" && body.code.trim()
          ? body.code.trim()
          : "sandbox_checkpoint_failed";
        return json(200, { ok: true, checkpointFail, code: checkpointFailCode });
      }
      if (action === "set_snapshot_quota") {
        if (body.clear) mockSnapshots.length = 0;
        if (typeof body.limit === "number" && Number.isFinite(body.limit)) {
          mockSnapshotLimit = Math.max(1, Math.floor(body.limit));
        }
        if (typeof body.foreignCount === "number" && Number.isFinite(body.foreignCount) && body.foreignCount > 0) {
          const count = Math.floor(body.foreignCount);
          const base = now();
          for (let i = 0; i < count; i += 1) {
            const seq = ++snapshotSeq;
            mockSnapshots.push({
              id: `snap_foreign_${seq}`,
              name: `ops-foreign-${seq}`,
              sessionId: null,
              createdAt: base - (count - i) * 1000,
              foreign: true,
            });
          }
        }
        snapshotQuotaEnabled = body.enabled === undefined ? true : Boolean(body.enabled);
        return json(200, {
          ok: true,
          enabled: snapshotQuotaEnabled,
          limit: mockSnapshotLimit,
          snapshots: [...mockSnapshots],
        });
      }
      if (action === "rotate_credentials") {
        const sid = String(body.sessionId ?? "");
        if (!sid) return error(400, "sessionId is required");
        const existing = sandboxRecords.get(sid);
        const oldSandboxId = existing?.sandboxId ?? "none";
        const newSandboxId = `sbx_${++sandboxSeq}`;
        sandboxRecords.set(sid, {
          sandboxId: newSandboxId,
          sessionId: sid,
          userId: existing?.userId ?? ownerForSession(sid),
          credentialKeyId: existing?.credentialKeyId ?? `rk_v${relayKeyGeneration}`,
          status: "bound",
          status_detail: existing?.status_detail ?? null,
          last_checkpoint_id: existing?.last_checkpoint_id ?? `chk_${sid}_${sandboxSeq}`,
          releaseReason: null,
        });
        auditEvents.push({ type: "credentials_rotated", sessionId: sid, detail: `${oldSandboxId}->${newSandboxId}` });
        return json(200, { ok: true, oldSandboxId, newSandboxId });
      }
      if (action === "kill_sandbox") {
        const sid = String(body.sessionId ?? "");
        if (!sid) return error(400, "sessionId is required");
        exportCos(sid);
        const existing = sandboxRecords.get(sid);
        const oldSandboxId = existing?.sandboxId ?? null;
        if (existing) {
          existing.status = "terminated";
          existing.status_detail = "provider_drift: container killed";
          existing.releaseReason = "provider_drift";
        } else {
          sandboxRecords.set(sid, {
            sandboxId: `sbx_${++sandboxSeq}`,
            sessionId: sid,
            userId: ownerForSession(sid),
            credentialKeyId: `rk_v${relayKeyGeneration}`,
            status: "terminated",
            status_detail: "provider_drift: container killed",
            last_checkpoint_id: null,
            releaseReason: "provider_drift",
          });
        }
        forcedBusy.delete(sid);
        running.delete(sid);
        continued.delete(sid);
        startingUntil.delete(sid);
        coldSessions.add(sid);
        gateway.stopAll();
        auditEvents.push({ type: "sandbox_killed", sessionId: sid, detail: oldSandboxId ?? undefined });
        return json(200, { ok: true, sessionId: sid, oldSandboxId });
      }
      if (action === "set_platform_refusal") {
        const mode = body.mode;
        platformRefusal =
          mode === "capacity" || mode === "circuit_open" || mode === "disabled" || mode === "timeout"
            ? mode
            : null;
        return json(200, { ok: true, mode: platformRefusal });
      }
      if (action === "rotate_relay_key") {
        const prevKeyId = `rk_v${relayKeyGeneration}`;
        relayKeyGeneration += 1;
        const nextKeyId = `rk_v${relayKeyGeneration}`;
        const liveIds = [...new Set([...running, ...startingUntil.keys()])];
        const recycled: string[] = [];
        for (const sid of liveIds) {
          releaseSandboxInternal(sid, "relay_key_rotated", false);
          auditEvents.push({ type: "relay_key_rotated", sessionId: sid, detail: `${prevKeyId}->${nextKeyId}` });
          recycled.push(sid);
        }
        gateway.stopAll();
        return json(200, { ok: true, relayKeyGeneration, credentialKeyId: nextKeyId, recycled });
      }
      if (action === "set_degraded") {
        const sid = String(body.sessionId ?? "");
        if (!sid) return error(400, "sessionId is required");
        const isDegraded = body.degraded === undefined ? true : Boolean(body.degraded);
        if (isDegraded) degradedSessions.add(sid);
        else degradedSessions.delete(sid);
        const existing = sandboxRecords.get(sid);
        if (existing) {
          existing.status_detail = isDegraded ? "restore_degraded: mock degraded restore" : null;
        }
        return json(200, { ok: true, sessionId: sid, degraded: isDegraded });
      }
      return error(400, `Unknown mock control action: ${action}`);
    }),

    // Reserved Agent runtime endpoints (contract with the control plane).
    compile("GET", "/api/agent-runtime/config", () =>
      json(200, {
        agentRuntime: "opencode",
        opencodeGatewayBaseUrl: "/api/opencode",
        opencodeAppBaseUrl: "/opencode-app",
        activePin: MOCK_RUNTIME_PIN,
      })),
    compile("GET", `${collection}/:sessionId/runtime`, (params) => {
      if (!knownSession(params.workspaceId, params.sessionId)) {
        return error(403, "Session does not belong to this workspace", "forbidden");
      }
      return runtimeGet(params.sessionId);
    }),
    compile("POST", `${collection}/:sessionId/runtime`, (params, request) => {
      if (!knownSession(params.workspaceId, params.sessionId)) {
        return error(403, "Session does not belong to this workspace", "forbidden");
      }
      const intent = (request.body ?? {}) as { intent?: string };
      return runtimePost(params.sessionId, intent.intent);
    }),

    // Enough of the other product APIs for the shell's views to open.
    compile("GET", "/api/deep-research/sessions", () => json(200, [...researchSessions.values()])),
    compile("POST", "/api/deep-research/sessions", (_params, request) => {
      const body = (request.body ?? {}) as { title?: string; workspaceId?: string };
      const created = {
        id: randomId("dr"),
        title: body.title || "New research",
        status: "draft",
        workspaceId: body.workspaceId ?? "",
      };
      researchSessions.set(created.id, created);
      return json(201, created);
    }),
    compile("PATCH", "/api/deep-research/sessions/:id", (params, request) => {
      const target = researchSessions.get(params.id);
      if (!target) return error(404, "Not Found");
      const body = (request.body ?? {}) as { title?: string };
      if (body.title?.trim()) target.title = body.title.trim();
      return json(200, target);
    }),
    compile("DELETE", "/api/deep-research/sessions/:id", (params) => {
      researchSessions.delete(params.id);
      return json(200, { ok: true });
    }),
    compile("POST", "/api/deep-research/demo-seed", () => json(200, { ok: true })),
    compile("GET", "/api/skills", () => json(200, mockSkills)),
    compile("POST", "/api/files/mkdir", (_params, request) =>
      json(200, { path: ((request.body ?? {}) as { path?: string }).path ?? "" })),
    compile("GET", "/api/files/browse", () => json(200, { path: "", parent: null, entries: [] })),

    // Manifest of the stand-in App. In the dev server the built files answer first;
    // this also covers a missing build and the pins that only exist for scenarios.
    compile("GET", "/opencode-app/:pinId/manifest.json", (params) => {
      if (params.pinId !== MOCK_RUNTIME_PIN && params.pinId !== MISMATCH_PIN) {
        return error(404, `No OpenCode App build for pin ${params.pinId}`);
      }
      return json(200, appManifest(params.pinId));
    }),
  ];

  async function handle(request: MockRequest): Promise<MockResponse> {
    await new Promise<void>((resolve) => setTimeout(resolve, latencyMs));
    // `?mock=` is read per request, so the scenario can change under a running page.
    const scenario = scenarioOf();
    if (scenario !== activeScenario) switchScenario(scenario);
    // Once the mock session expired, every protected API answers like the control plane would.
    if (!signedIn && request.path.startsWith("/api/") && !PUBLIC_API_PATHS.has(request.path)) {
      return error(401, "Unauthorized");
    }
    for (const route of routes) {
      if (route.method !== request.method) continue;
      const match = route.pattern.exec(request.path);
      if (!match) continue;
      const params: Params = {};
      route.keys.forEach((key, index) => {
        params[key] = decodeLenient(match[index + 1]);
      });
      return route.handler(params, request);
    }
    if (request.path.startsWith("/api/opencode/")) return gateway.handle(request);
    return error(404, `Mock API has no handler for ${request.method} ${request.path}`);
  }

  // The story starts signed in; under session-expiry that is when its clock starts.
  signIn();

  return { handle, scenario: scenarioOf };
}

import { SandboxConfigError, SandboxError } from "./broker/errors";
import type { BrokerDeps } from "./broker/broker";
import type { ProviderName } from "./broker/types";
import type { FastifyRequest } from "fastify";
import type { AuthContext } from "@/types/auth";
import type { SandboxBroker } from "./broker/broker";
import type { EnsureResult } from "./broker/types";
import type { Config } from "./config";
import type { RuntimeSessionStore } from "./runtime-sessions";
import { arrived, isSuccess, jsonObject, ownHeaders, READ_LIMIT, readBody, send, targetFor } from "./gateway/upstream";

/**
 * The ids in the runtime's answer to `GET /api/session/active`: the sessions
 * with a turn running. OpenCode names each as a key (`{"ses_…": {"type":
 * "running"}}`) and answers `{}` (or `[]`) when nothing runs. Null for a shape
 * that names no ids.
 */
export function activeSessionIds(data: unknown): Set<string> | null {
  if (Array.isArray(data)) {
    return data.every((id) => typeof id === "string") ? new Set(data as string[]) : null;
  }
  if (data === null || typeof data !== "object") return null;
  const ids = Object.keys(data as Record<string, unknown>);
  return ids.every((id) => id.length > 0) ? new Set(ids) : null;
}

/** How long the control plane waits for a sandbox to say whether a turn runs. */
const TURN_ASK_TIMEOUT_MS = 5_000;

/**
 * What a binding knows about its workspace. Both values are resolved by the
 * real implementation with the Next app's own workspace rules.
 */
export interface WorkspaceBinding {
  /** Canonical workspace folder. The Gateway pins every runtime request to it. */
  directory: string;
  /** Owner of the workspace's Agent History. */
  ownerUserId: string;
}

/** Where the runtime of a binding lives and what the Gateway enforces on it. */
export interface RuntimeTarget {
  baseUrl: string;
  password: string;
  /** Recorded in the mapping table; the Broker will decide it per session. */
  sandboxId: string;
  pin: string;
  /** Tool actions the Gateway refuses in every runtime session, on top of the app's rules. */
  forceDeny: string[];
  /** Extra headers for this sandbox (AGS access token). Empty for docker. */
  extraHeaders?: Record<string, string>;
}

/** Where `continue` placed the session's sandbox, when the Broker is on. */
export interface SandboxPlacement {
  sandboxId: string;
  runtimePin: string;
  /** In-sandbox directory the Gateway pins, when it is not the product path. */
  directory?: string;
  /** Outcome reported by `broker.ensure` (used to detect replacement without restore). */
  runtimeStatus?: EnsureResult["runtimeStatus"];
  /**
   * Checkpoint id when L2 state was loaded for this placement. Present for
   * `restored` and for `degraded` after a successful apply with verify gaps;
   * absent when ensure fell through to a blank sandbox.
   */
  checkpointId?: string | null;
}

/**
 * Why the control plane refuses to start a runtime for a caller: Billing's
 * decision (402) or the sandbox limit (429). The body is what the browser
 * receives; the frontend classifies by its `code` field first.
 */
export interface EligibilityRefusal {
  status: 402 | 429 | 503;
  body: Record<string, unknown>;
}

/**
 * Everything the control plane needs from the outside. `index.ts` wires the
 * real implementations (MySQL, COS, the workspace rules); tests and the smoke
 * run pass in-memory ones.
 */
export interface AppDeps {
  authenticate(request: FastifyRequest): Promise<AuthContext | null>;
  /**
   * Whether a per-sandbox relay token may call the Relay: signed with
   * RELAY_KEY, not expired, and its sandbox still live. Absent without a broker.
   */
  verifyRelayToken?(token: string): Promise<boolean>;
  runtimeSessions: RuntimeSessionStore;
  /** The workspace's folder and owner when the caller may use it, else null. */
  resolveWorkspace(auth: AuthContext, workspaceId: string): Promise<WorkspaceBinding | null>;
  /** Whether the product session exists in the workspace's Agent History. */
  productSessionExists(input: {
    ownerUserId: string;
    workspaceId: string;
    productSessionId: string;
  }): Promise<boolean>;
  /**
   * OpenCode messages copied to COS before the sandbox went away, plus the
   * session id they belong to. Null when this product session has no transcript
   * to put back. Used so a fresh sandbox continues that same session.
   */
  loadOpenCodeTranscript?(input: {
    ownerUserId: string;
    workspaceId: string;
    productSessionId: string;
  }): Promise<{ sessionId: string; messages: unknown[] } | null>;
  runtime: RuntimeTarget;
  /**
   * Billing eligibility and the sandbox limit, asked before a runtime is
   * started for a session. Absent until Billing and the Broker are wired in:
   * nothing is refused then.
   */
  checkEligibility?(input: {
    auth: AuthContext;
    workspaceId: string;
    productSessionId: string;
  }): Promise<EligibilityRefusal | null>;
  /**
   * Billing has already allowed this `continue`. Create or reuse the session's
   * sandbox. A quota refusal (429) and a retry-later refusal (503: platform
   * capacity, open circuit, sandboxes off) are returned; other broker failures throw.
   */
  acquireSandbox?(input: {
    auth: AuthContext;
    workspaceId: string;
    productSessionId: string;
    directory: string;
  }): Promise<SandboxPlacement | { refusal: EligibilityRefusal }>;
  /** The runtime the Gateway and `continue` talk to for this binding. */
  runtimeFor?(binding: { sandboxId: string; productSessionId: string }): Promise<RuntimeTarget>;
  /** Whether a bound session still has a live/resumable sandbox (Broker on). */
  isSandboxUsable?(input: { productSessionId: string; verifyAlive?: boolean }): Promise<boolean>;
  /** Why the session's live sandbox runs without the state of its last checkpoint (Broker on). */
  sandboxRestoreNotice?(productSessionId: string): Promise<string | null>;
  /** Gateway feedback when forwarding to a sandbox fails at the network layer. */
  onRuntimeUnreachable?(binding: { productSessionId: string }): Promise<void>;
  /** A prompt was accepted for the product session: its sandbox must not be paused or reclaimed while the turn runs. */
  onTurnStarted?(binding: { productSessionId: string }): Promise<void>;
  /** The turn the Gateway followed is over; the sandbox becomes idle unless its runtime still runs a turn. */
  onTurnEnded?(binding: { productSessionId: string }): Promise<void>;
  /**
   * Put a prompt's inline attachments on the sandbox's filesystem, under the
   * session's working directory, and answer with the paths written. One failed
   * write fails the call: the Gateway then forwards the prompt unchanged.
   */
  stagePromptFiles?(input: {
    productSessionId: string;
    directory: string;
    files: Array<{ relativePath: string; bytes: Buffer }>;
  }): Promise<string[]>;
  /** Present when SANDBOX_MODE=remote, so the process can run broker maintenance. */
  sandboxBroker?: SandboxBroker;
}

/** `"a, b"` → `["a", "b"]`. Blank names are dropped. */
export function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function runtimeTargetFromConfig(config: Config): RuntimeTarget {
  return {
    baseUrl: config.OPENCODE_BASE_URL,
    password: config.OPENCODE_PASSWORD ?? "",
    sandboxId: config.OPENCODE_SANDBOX_ID,
    pin: config.OPENCODE_RUNTIME_PIN,
    forceDeny: parseList(config.OPENCODE_FORCE_DENY),
  };
}

function messageForImport(item: unknown): unknown {
  if (item !== null && typeof item === "object" && !Array.isArray(item)) {
    const { opencodeSessionId: _tag, ...rest } = item as Record<string, unknown>;
    return rest;
  }
  return item;
}

/** Session id stamped on the L1 export, or the id inside an OpenCode message info. */
function openCodeSessionId(messages: unknown[]): string | null {
  for (const item of messages) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as { opencodeSessionId?: unknown; info?: { id?: unknown } };
    if (typeof record.opencodeSessionId === "string" && record.opencodeSessionId) return record.opencodeSessionId;
    if (typeof record.info?.id === "string" && record.info.id) return record.info.id;
  }
  return null;
}

/**
 * The real dependencies. Imported only when AGENT_RUNTIME=opencode, so the
 * relay alone can still start without a database or COS configuration.
 */
export async function createProductionDeps(config: Config): Promise<AppDeps> {
  const [auth, access, history, sessions, { readControlPlaneEnv }] = await Promise.all([
    import("./auth"),
    import("@/lib/auth/workspace-access"),
    import("@/lib/storage/agent-history"),
    import("./runtime-sessions"),
    import("@/lib/control-plane-env"),
  ]);
  const controlPlane = readControlPlaneEnv(process.env);
  const runtimeSessions = sessions.createMysqlRuntimeSessions(controlPlane);
  const historyStore = history.getAgentHistoryStore();
  const billing = await import("./billing/eligibility");
  const { readBrokerConfig } = await import("./broker/config");
  const brokerConfig = readBrokerConfig(process.env);
  const runtime = runtimeTargetFromConfig(config);

  let sandboxBroker: SandboxBroker | undefined;
  let acquireSandbox: AppDeps["acquireSandbox"];
  let runtimeFor: AppDeps["runtimeFor"];
  let verifyRelayToken: AppDeps["verifyRelayToken"];
  if (brokerConfig.mode === "remote") {
    const [{ createBrokerFromEnv }, { MysqlSandboxStore }, { getPool }, { DOCKER_CONTAINER_WORKDIR }, { SandboxProviderError, SandboxQuotaExceededError }] =
      await Promise.all([
        import("./broker"),
        import("./broker/mysql-store"),
        import("@/lib/db"),
        import("./broker/providers/docker"),
        import("./broker/errors"),
      ]);
    const pool = getPool();
    const store = new MysqlSandboxStore(pool, controlPlane);
    const credentialsModule = await import("./broker/credentials");
    const { LIVE_STATUSES } = await import("./broker/types");
    const credentials = credentialsModule.createSandboxCredentials({
      relayKey: config.RELAY_KEY,
      opencodePassword: config.OPENCODE_PASSWORD,
      ttlSec: Number(process.env.SANDBOX_CREDENTIAL_TTL_SEC) || undefined,
      // Only when the search proxy has a credential to attach: an address with
      // nothing behind it would turn every search into a 503 the model has to
      // read, and the image falls back to its built-in websearch without one.
      searchBaseUrl:
        config.WSA_SECRET_ID && config.WSA_SECRET_KEY
          ? process.env.SANDBOX_SEARCH_BASE_URL?.trim() ||
            controlPlaneRoute(config, process.env, "search/v1")
          : undefined,
      searchCredentialInUrl: config.SEARCH_ALLOW_URL_CREDENTIAL,
    });
    // The password a sandbox was given: its own when it got per-sandbox
    // credentials, the process password for one created before them.
    const ownPassword = (record: { id: string; credentialKeyId?: string | null }) =>
      record.credentialKeyId && config.OPENCODE_PASSWORD
        ? credentialsModule.sandboxPassword(config.OPENCODE_PASSWORD, record.id)
        : config.OPENCODE_PASSWORD ?? "";
    if (credentials && config.RELAY_KEY) {
      const relayKey = config.RELAY_KEY;
      verifyRelayToken = async (token) => {
        const claims = credentialsModule.verifyRelayToken(relayKey, token);
        if (!claims) return false;
        const record = await store.get(claims.sid);
        return (
          !!record &&
          record.userId === claims.uid &&
          record.credentialKeyId === credentials.keyId &&
          LIVE_STATUSES.includes(record.status)
        );
      };
    }
    const { syncSandboxTranscript } = await import("./history/l1-sync");
    const l1Log = {
      warn(message: string, detail?: Record<string, unknown>) {
        console.warn(`[l1-sync] ${message}`, detail ?? "");
      },
    };
    const exportTranscript = async (record: {
      id: string;
      sessionId: string;
      endpoint: string | null;
      providerRef?: string | null;
      credentialKeyId?: string | null;
    }) => {
      let extraHeaders: Record<string, string> = {};
      let password = ownPassword(record);
      if (sandboxBroker) {
        try {
          extraHeaders = await sandboxBroker.endpointHeaders(record.sessionId);
        } catch {
          extraHeaders = {};
        }
        password = await passwordForSandbox(sandboxBroker, record.providerRef, password);
      }
      await syncSandboxTranscript({
        record,
        sessions: runtimeSessions,
        store: historyStore,
        password,
        extraHeaders,
        log: l1Log,
        ...l1SyncLimits(process.env),
      });
    };
    // A sandbox is paused for quota only when it is idle, and the broker cannot
    // see a turn: this is what it asks before treating a busy sandbox as idle.
    // A sandbox that does not answer in time is not a sandbox with no turn: the
    // answer is null, and the sandbox stays busy. Maintenance holds one lock
    // for all of it, so the wait is bounded.
    const isTurnRunning: BrokerDeps["isTurnRunning"] = async (record) => {
      const binding = await runtimeSessions.findByProductSessionId(record.sessionId);
      if (!binding || !runtimeFor) return false;
      const target = await runtimeFor({ sandboxId: record.id, productSessionId: record.sessionId });
      const request = send(targetFor(target, "/api/session/active", binding.directory), "GET", ownHeaders(target, binding.directory));
      const timer = setTimeout(() => request.destroy(), TURN_ASK_TIMEOUT_MS);
      try {
        const response = await arrived(request);
        const body = await readBody(response, READ_LIMIT);
        if (!isSuccess(response.statusCode ?? 502) || body === null) return null;
        const running = activeSessionIds(jsonObject(body)?.data);
        return running === null ? null : binding.opencodeSessionIds.some((id) => running.has(id));
      } finally {
        clearTimeout(timer);
      }
    };
    sandboxBroker = createBrokerFromEnv(pool, {
      onBeforeRelease: (record) => exportTranscript(record),
      onIdle: (record) => exportTranscript(record),
      credentials,
      isTurnRunning,
    });
    const directory = sandboxWorkdir(brokerConfig.provider, DOCKER_CONTAINER_WORKDIR);
    acquireSandbox = async (input) => {
      try {
        const ensured = await sandboxBroker!.ensure({
          userId: input.auth.user.id,
          workspaceId: input.workspaceId,
          sessionId: input.productSessionId,
          workspacePath: input.directory,
          runtimeEnv: sandboxRuntimeEnv(config),
        });
        return {
          sandboxId: ensured.sandboxId,
          runtimePin: ensured.runtimePin ?? runtime.pin,
          directory,
          runtimeStatus: ensured.runtimeStatus,
          checkpointId: ensured.checkpointId,
        };
      } catch (error) {
        if (error instanceof SandboxQuotaExceededError) {
          const names = await activeSessionNames({
            sessionIds: error.activeSessionIds,
            sandboxes: () => sandboxBroker!.listForUser(input.auth.user.id),
            listSessions: async (workspaceId) => {
              const workspace = await access.findOwnedWorkspace(input.auth, workspaceId);
              if (!workspace) return [];
              return (await historyStore.listSessions(history.historyOwnerId(workspace), workspaceId)).sessions;
            },
          });
          return {
            refusal: {
              status: 429,
              body: {
                error: error.message,
                code: "quota_exceeded",
                quota: {
                  limit: error.limit,
                  active: error.activeSessionIds.map((productSessionId) => ({
                    productSessionId,
                    name: names.get(productSessionId) ?? productSessionId,
                  })),
                },
              },
            },
          };
        }
        const refusal = sandboxErrorRefusal(error);
        if (refusal) return { refusal };
        throw error;
      }
    };
    runtimeFor = async (binding) => {
      let record = await store.get(binding.sandboxId);
      // Idle reclaim clears the endpoint and stops the container. The binding
      // still says ready, so the next Gateway request resumes that sandbox
      // instead of answering 500. wake never creates one.
      if (!record?.endpoint) {
        const ensured = await sandboxBroker!.wake(binding.productSessionId);
        record = await store.get(ensured.sandboxId);
      }
      if (!record?.endpoint) {
        throw new SandboxProviderError(`Sandbox ${binding.sandboxId} has no endpoint`);
      }
      await sandboxBroker!.touch(binding.productSessionId);
      let extraHeaders: Record<string, string> = {};
      try {
        extraHeaders = await sandboxBroker!.endpointHeaders(binding.productSessionId);
      } catch {
        extraHeaders = {};
      }
      return {
        ...runtime,
        // The sandbox checks the password it was created with, not a later rotation.
        password: await passwordForSandbox(sandboxBroker!, record.providerRef, ownPassword(record)),
        baseUrl: record.endpoint,
        sandboxId: record.id,
        pin: record.runtimePin ?? runtime.pin,
        extraHeaders,
      };
    };
  }

  return {
    authenticate: auth.authenticateRequest,
    verifyRelayToken,
    runtimeSessions,
    async resolveWorkspace(authContext, workspaceId) {
      const workspace = await access.findOwnedWorkspace(authContext, workspaceId);
      if (!workspace) return null;
      const check = await access.checkWorkspacePathsAccess(authContext, [workspace.folderPath]);
      if (!check.ok) return null;
      return {
        directory: check.canonicalPaths[0],
        ownerUserId: history.historyOwnerId(workspace),
      };
    },
    productSessionExists(input) {
      return historyStore.sessionExists(
        input.ownerUserId,
        input.workspaceId,
        input.productSessionId,
      );
    },
    async loadOpenCodeTranscript(input) {
      try {
        const record = await historyStore.getSession(
          input.ownerUserId,
          input.workspaceId,
          input.productSessionId,
        );
        const messages = record.opencode?.messages ?? [];
        const sessionId = openCodeSessionId(messages);
        if (!sessionId || messages.length === 0) return null;
        return { sessionId, messages: messages.map(messageForImport) };
      } catch {
        return null;
      }
    },
    runtime,
    checkEligibility: (input) => billing.checkBillingEligibility(input),
    acquireSandbox,
    runtimeFor,
    isSandboxUsable: sandboxBroker
      ? ({ productSessionId, verifyAlive }) =>
          sandboxBroker!.hasUsableSandbox(productSessionId, { verifyAlive })
      : undefined,
    sandboxRestoreNotice: sandboxBroker
      ? (productSessionId) => sandboxBroker!.restoreNotice(productSessionId)
      : undefined,
    onTurnStarted: sandboxBroker ? (binding) => sandboxBroker!.markBusy(binding.productSessionId) : undefined,
    onTurnEnded: sandboxBroker ? (binding) => sandboxBroker!.settleTurn(binding.productSessionId) : undefined,
    stagePromptFiles: sandboxBroker
      ? async ({ productSessionId, directory, files }) => {
          const root = directory.replace(/\/+$/, "");
          const written: string[] = [];
          for (const file of files) {
            await sandboxBroker!.writeFile(productSessionId, `${root}/${file.relativePath}`, file.bytes);
            written.push(file.relativePath);
          }
          return written;
        }
      : undefined,
    onRuntimeUnreachable: sandboxBroker
      ? async ({ productSessionId }) => {
          await sandboxBroker!.reportUnreachable(productSessionId).catch(() => undefined);
        }
      : undefined,
    sandboxBroker,
  };
}

/**
 * Names of the sessions holding a user's sandbox slots, for the 429 card's
 * "switch to …" buttons. They may live in other workspaces of the user. A name
 * that cannot be read falls back to the id, which still switches correctly.
 */
export async function activeSessionNames(input: {
  sessionIds: string[];
  sandboxes: () => Promise<Array<{ sessionId: string; workspaceId: string }>>;
  listSessions: (workspaceId: string) => Promise<Array<{ id: string; name: string }>>;
}): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (input.sessionIds.length === 0) return names;
  const wanted = new Set(input.sessionIds);
  let workspaces: Set<string>;
  try {
    workspaces = new Set((await input.sandboxes()).filter((s) => wanted.has(s.sessionId)).map((s) => s.workspaceId));
  } catch {
    return names;
  }
  for (const workspaceId of workspaces) {
    try {
      for (const session of await input.listSessions(workspaceId)) {
        if (wanted.has(session.id) && session.name) names.set(session.id, session.name);
      }
    } catch {
      // Ids still let the user switch.
    }
  }
  return names;
}

/**
 * Password the Gateway must send to this sandbox. The instance keeps the one
 * it was started with; the process password is only the fallback for a
 * provider that cannot read it back (and for the static sidecar).
 */
export async function passwordForSandbox(
  broker: { runtimePassword(providerRef: string): Promise<string | null> },
  providerRef: string | null | undefined,
  fallback: string,
): Promise<string> {
  if (!providerRef) return fallback;
  try {
    const baked = await broker.runtimePassword(providerRef);
    if (baked) return baked;
  } catch {
    // Reading the container env failed. The process password is the only one left.
  }
  return fallback;
}

/**
 * Optional limits for the L1 transcript export (defaults live in l1-sync.ts:
 * 200 messages a page, 50 pages a runtime session, a 20s budget). Unset or
 * invalid values keep the defaults.
 */
export function l1SyncLimits(env: NodeJS.ProcessEnv): { pageLimit?: number; maxPagesPerSession?: number; budgetMs?: number } {
  const positive = (name: string) => {
    const value = Number(env[name]);
    return Number.isInteger(value) && value > 0 ? value : undefined;
  };
  const limits = {
    pageLimit: positive("L1_SYNC_PAGE_LIMIT"),
    maxPagesPerSession: positive("L1_SYNC_MAX_PAGES"),
    budgetMs: positive("L1_SYNC_BUDGET_MS"),
  };
  return Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined));
}

/**
 * Broker refusals that are not the user's fault and pass with time (platform
 * capacity, the create circuit breaker, sandboxes turned off) carry 503 and a
 * code. Without this they reached Fastify's default handler as a bare 500
 * (gate S5: "平台上限 503 可读"). Other broker errors keep failing loudly.
 */
export function retryLaterRefusal(error: unknown): { status: 503; body: { error: string; code: string } } | null {
  const refusal = sandboxErrorRefusal(error);
  return refusal?.status === 503 ? refusal as { status: 503; body: { error: string; code: string } } : null;
}

/**
 * A broker failure the continue path can show as-is. The Fastify handler only
 * reads `statusCode`, so a SandboxError's `httpStatus` otherwise became a 500
 * whose body said "Internal Server Error" and hid `code`.
 */
export function sandboxErrorRefusal(error: unknown): { status: number; body: { error: string; code: string } } | null {
  if (!(error instanceof SandboxError)) return null;
  const cause = (error as { cause?: unknown }).cause;
  const detail = cause instanceof Error ? cause.message.trim() : "";
  const message = detail && !error.message.includes(detail) ? `${error.message}: ${detail}` : error.message;
  return { status: error.httpStatus, body: { error: message.slice(0, 500), code: error.code } };
}

/**
 * The directory OpenCode must be asked for inside a sandbox. Docker and AGS
 * both mount the session's workspace at `/workspace`; the binding's host
 * path (`/research/users/...`) does not exist there and OpenCode answers it
 * with 404 LocationNotFoundError. `undefined` keeps the binding's directory.
 */
export function sandboxWorkdir(provider: ProviderName, workdir = "/workspace"): string | undefined {
  return provider === "docker" || provider === "ags" ? workdir : undefined;
}

/**
 * Where a sandbox finds the Relay and which model it asks for. The delivered
 * runtime image (innoscale-opencode-runtime:v2.4.3) asks the Relay for
 * INNOSCALE_RELAY_MODEL (default "innoscale-relay", which the Relay would not
 * know), so the configured model is passed explicitly.
 *
 * No secret is here. The relay token and the sandbox's own password come from
 * broker/credentials.ts per sandbox, under both names in use: the local sidecar
 * (deploy/opencode/opencode.json) reads INNOSCALE_RELAY_KEY / OPENCODE_PASSWORD,
 * the runtime image requires INNOSCALE_RELAY_API_KEY / OPENCODE_SERVER_PASSWORD.
 */
/**
 * Where the control plane serves `path`, for a sandbox that cannot resolve the
 * compose service name.
 *
 * Relay, SCP and search are three routes of one api process on one origin. A
 * deployment that said where its relay is has therefore already said where the
 * other two are, and deriving them is what keeps a new environment from having
 * to repeat the same host three times -- or from naming a host for one of them
 * that is not serving the others. Each still takes an explicit override, for a
 * deployment that really does split them.
 */
export function controlPlaneRoute(
  config: Config,
  env: NodeJS.ProcessEnv,
  path: "search/v1" | "scp/v1",
): string {
  const fallback = `http://api:${config.PORT}/${path}`;
  const relay = env.SANDBOX_RELAY_BASE_URL?.trim();
  if (!relay) return fallback;
  try {
    return new URL(`/${path}`, relay).toString();
  } catch {
    // An unparseable relay address is the deployment's problem to fix, not
    // ours to guess at: fall back rather than build a URL out of a typo.
    return fallback;
  }
}

export function sandboxRuntimeEnv(config: Config, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  if (config.RELAY_KEY) {
    out.INNOSCALE_RELAY_BASE_URL =
      env.SANDBOX_RELAY_BASE_URL?.trim() || `http://api:${config.PORT}/relay/v1`;
    const model = env.SANDBOX_RELAY_MODEL?.trim() || env.LLM_MODEL?.trim();
    if (model) out.INNOSCALE_RELAY_MODEL = model;
  }
  // Where a skill reaches the SCP Hub. Only the address travels: the Hub key
  // stays in the control plane, and the sandbox proves who it is with the
  // INNOSCALE_RELAY_API_KEY it was already given.
  if (config.SCP_HUB_API_KEY) {
    out.INNOSCALE_SCP_BASE_URL =
      env.SANDBOX_SCP_BASE_URL?.trim() || controlPlaneRoute(config, env, "scp/v1");
  }
  // The runtime image's entrypoint picks its default agent from this variable
  // and starts `bioeval`, which denies skills, when it is not sent. An image
  // without the variable ignores it.
  const agent = env.SANDBOX_DEFAULT_AGENT?.trim();
  if (agent) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(agent)) {
      throw new SandboxConfigError(`SANDBOX_DEFAULT_AGENT "${agent}" is not an agent name`);
    }
    out.INNOSCALE_DEFAULT_AGENT = agent;
  }
  return out;
}

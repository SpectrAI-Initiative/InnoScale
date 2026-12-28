import { SandboxConfigError, SandboxError } from "./broker/errors";
import type { BrokerDeps } from "./broker/broker";
import type { ProviderName, SandboxRecord } from "./broker/types";
import type { FastifyRequest } from "fastify";
import type { AuthContext } from "@/types/auth";
import type { AgentSessionRecord } from "@/lib/storage/agent-history";
import type { SessionLauncher } from "./binding/session-launcher";
import type { SandboxBroker } from "./broker/broker";
import type { SandboxEventHub } from "./broker/event-hub";
import type { EnsureResult } from "./broker/types";
import type { HostState } from "./broker/host-state";
import type { SandboxQueueDispatcher } from "./broker/queue-dispatcher";
import type { SandboxQueueStore } from "./broker/queue-store";
import type { Config } from "./config";
import type { GatewayTurnRunner } from "./gateway/turn-runner";
import type { RuntimeRestoreStore } from "./history/l1-context";
import type { RuntimeSessionStore } from "./runtime-sessions";
import type { TelemetryBatcher, TelemetryEnv, TelemetryMode } from "./telemetry/types";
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
  /** This sandbox was provisioned with the Tencent search proxy. */
  expectWebSearch?: boolean;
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
  /** Human-readable restore/degradation notes from Broker ensure. */
  restoreNotes?: string[];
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
  uploadWorkspaceCsv?: (folder: string, name: string, content: string) => Promise<void>;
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
  /**
   * The product-facing state of the session's host (启动中 / 运行中 / 待命中 /
   * 已休眠), or null when it has none. Absent without a broker.
   */
  describeHost?(productSessionId: string): Promise<{ state: HostState; lastActiveAt: string } | null>;
  /** Names of the given sessions from Agent History, for the host overview. */
  sessionNames?(auth: AuthContext, hosts: Array<{ sessionId: string; workspaceId: string }>): Promise<Map<string, string>>;
  /** Gateway: a prompt turn was accepted by the runtime (host becomes 运行中). */
  onTurnStart?(binding: { productSessionId: string }): Promise<void>;
  /** Gateway: the prompt turn finished, failed or timed out (host becomes 待命中). */
  onTurnEnd?(binding: { productSessionId: string }): Promise<void>;
  /** Gateway feedback when forwarding to a sandbox fails at the network layer. */
  onRuntimeUnreachable?(binding: { productSessionId: string }): Promise<void>;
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
  /** Telemetry mode, environment tag, and UI ingest batcher. */
  telemetry?: {
    mode: TelemetryMode;
    env: TelemetryEnv;
    batcher?: TelemetryBatcher;
  };
  /** Shared control-plane queue store when SANDBOX_MODE=remote. */
  sandboxQueueStore?: SandboxQueueStore;
  /** Shared FIFO queue dispatcher when SANDBOX_MODE=remote. */
  sandboxQueueDispatcher?: SandboxQueueDispatcher;
  /** User-level SSE event hub for GET /api/sandbox/events when SANDBOX_MODE=remote. */
  sandboxEventHub?: SandboxEventHub;
  /** Shared runtime session launcher (interactive + queued). */
  sessionLauncher?: SessionLauncher;
  /** Shared Gateway turn/settlement runner (interactive + queued). */
  turnRunner?: GatewayTurnRunner;
  /** Optional L1 history loader used when bridging context into a brand-new OpenCode session. */
  loadHistoryRecord?: (input: {
    ownerUserId: string;
    workspaceId: string;
    productSessionId: string;
  }) => Promise<Pick<AgentSessionRecord, "session" | "messages" | "opencode"> | null>;
  /** Shared L1->L2 restore metadata store across launcher and runtime routes. */
  restoreNotes?: RuntimeRestoreStore;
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
  const { readTelemetryConfig } = await import("./telemetry/config");
  const telemetryConfig = readTelemetryConfig(process.env);
  const runtime = runtimeTargetFromConfig(config);

  let localLog: import("./telemetry/local-log").LocalTelemetryLog | undefined;
  let clsUploader: import("./telemetry/cls-client").ClsUploader | undefined;
  let telemetryBatcher: TelemetryBatcher | undefined;
  const telemetryLog = {
    warn(message: string, detail?: Record<string, unknown>) {
      console.warn(`[telemetry] ${message}`, detail ?? "");
    },
  };
  if (telemetryConfig.mode !== "off") {
    const [
      { createLocalTelemetryLog },
      { createClsClient },
      { createTelemetryBatcher },
    ] = await Promise.all([
      import("./telemetry/local-log"),
      import("./telemetry/cls-client"),
      import("./telemetry/batcher"),
    ]);
    localLog = createLocalTelemetryLog({
      logDir: telemetryConfig.logDir,
      maxMb: telemetryConfig.localLogMaxMb,
    });
    clsUploader = telemetryConfig.cls
      ? createClsClient({ target: telemetryConfig.cls })
      : undefined;
    telemetryBatcher = createTelemetryBatcher({
      localLog,
      clsUploader,
      log: telemetryLog,
    });
  }

  let uploadWorkspaceCsv: AppDeps["uploadWorkspaceCsv"];
  let sandboxBroker: SandboxBroker | undefined;
  let sandboxStoreForQueue: import("./broker/store").SandboxStore | undefined;
  let sandboxQueueStore: SandboxQueueStore | undefined;
  let sandboxEventHub: SandboxEventHub | undefined;
  let onTurnProgress: ((binding: { productSessionId: string }) => Promise<void>) | undefined;
  let acquireSandbox: AppDeps["acquireSandbox"];
  let runtimeFor: AppDeps["runtimeFor"];
  let verifyRelayToken: AppDeps["verifyRelayToken"];
  if (brokerConfig.mode === "remote") {
    const [{ createBrokerFromEnv }, { MysqlSandboxStore }, { MysqlSandboxQueueStore }, { SandboxEventHub }, { getPool }, { DOCKER_CONTAINER_WORKDIR }, { SandboxCapacityError, SandboxPausedError, SandboxQuotaExceededError, SandboxStoppedError }, { hostStateOf }] =
      await Promise.all([
        import("./broker"),
        import("./broker/mysql-store"),
        import("./broker/mysql-queue-store"),
        import("./broker/event-hub"),
        import("@/lib/db"),
        import("./broker/providers/docker"),
        import("./broker/errors"),
        import("./broker/host-state"),
      ]);
    const pool = getPool();
    const store = new MysqlSandboxStore(pool, controlPlane);
    sandboxStoreForQueue = store;
    sandboxQueueStore = new MysqlSandboxQueueStore(pool, controlPlane);
    sandboxEventHub = new SandboxEventHub();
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
    const { createL1SyncCursorCache, syncSandboxTranscript } = await import("./history/l1-sync");
    const l1CursorCache = createL1SyncCursorCache();
    const l1SyncQueues = new Map<string, Promise<void>>();
    const l1Log = {
      warn(message: string, detail?: Record<string, unknown>) {
        console.warn(`[l1-sync] ${message}`, detail ?? "");
      },
    };

    let exportTelemetry: (
      record: SandboxRecord,
      extraHeaders: Record<string, string>,
      password: string,
      closeOpenTurn?: string,
    ) => Promise<void> = async () => undefined;

    if (telemetryConfig.mode !== "off") {
      const [{ MysqlTelemetryCursorStore }, { syncSessionTelemetry }] = await Promise.all([
        import("./telemetry/cursor-store"),
        import("./telemetry/sync"),
      ]);
      const cursorStore = new MysqlTelemetryCursorStore(pool);
      exportTelemetry = async (record, extraHeaders, password, closeOpenTurn) => {
        await syncSessionTelemetry({
          record,
          env: telemetryConfig.env,
          sessions: runtimeSessions,
          cursorStore,
          localLog,
          clsUploader,
          password,
          extraHeaders,
          closeOpenTurn,
          log: telemetryLog,
        });
      };
    }

    const exportTranscriptOnce = async (
      record: SandboxRecord,
      telemetry: boolean | { closeOpenTurn: string },
    ) => {
      let extraHeaders: Record<string, string> = {};
      let password = ownPassword(record);
      if (sandboxBroker) {
        extraHeaders = await sandboxBroker.transcriptHeaders(record);
        password = await passwordForSandbox(sandboxBroker, record.providerRef, password);
      }
      try {
        await syncSandboxTranscript({
          record,
          sessions: runtimeSessions,
          store: historyStore,
          password,
          extraHeaders,
          cursorStore: l1CursorCache,
          refreshHeaders: sandboxBroker
            ? () => sandboxBroker!.transcriptHeaders(record, { forceRefresh: true })
            : undefined,
          log: l1Log,
          ...l1SyncLimits(process.env),
        });
      } finally {
        // Never throws: a CLS outage must not hold back the release.
        if (telemetry) {
          const closeOpenTurn = typeof telemetry === "object" ? telemetry.closeOpenTurn : undefined;
          await exportTelemetry(record, extraHeaders, password, closeOpenTurn);
        }
      }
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
    const exportTranscript = async (
      record: SandboxRecord,
      // Telemetry closes a turn at the idle boundary, so only the idle and
      // release hooks export it, never the mid-turn progress sync.
      options?: { clearCursorAfter?: boolean; telemetry?: boolean | { closeOpenTurn: string } },
    ) => {
      const prev = l1SyncQueues.get(record.sessionId) ?? Promise.resolve();
      const run = prev.then(
        () => exportTranscriptOnce(record, options?.telemetry ?? false),
        () => exportTranscriptOnce(record, options?.telemetry ?? false),
      );
      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      l1SyncQueues.set(record.sessionId, settled);
      try {
        await run;
      } finally {
        if (options?.clearCursorAfter) l1CursorCache.clear(record.id);
        if (l1SyncQueues.get(record.sessionId) === settled) l1SyncQueues.delete(record.sessionId);
      }
    };
    onTurnProgress = async ({ productSessionId }) => {
      if (!sandboxBroker) return;
      const record = await sandboxBroker.hostOf(productSessionId);
      if (!record || record.status !== "busy" || !record.endpoint) return;
      await exportTranscript(record);
    };
    if (brokerConfig.provider === "ags") {
      const { createAgsCsvWriter } = await import("./broker");
      uploadWorkspaceCsv = createAgsCsvWriter(brokerConfig.ags);
    }
    sandboxBroker = createBrokerFromEnv(pool, {
      onBeforeRelease: (record, reason, options) =>
        exportTranscript(record, {
          clearCursorAfter: true,
          // A paused sandbox resumes with its turn; a destroyed one never ends it.
          telemetry: options?.terminal ? { closeOpenTurn: `sandbox_released:${reason}` } : true,
        }),
      onIdle: (record) => exportTranscript(record, { telemetry: true }),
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
          restoreNotes: ensured.restoreNotes,
        };
      } catch (error) {
        if (error instanceof SandboxQuotaExceededError) {
          const live = await sandboxBroker!.listForUser(input.auth.user.id).catch(() => []);
          const names = await activeSessionNames({
            sessionIds: error.activeSessionIds,
            sandboxes: async () => live,
            listSessions: async (workspaceId) => {
              const workspace = await access.findOwnedWorkspace(input.auth, workspaceId);
              if (!workspace) return [];
              return historyStore.peekSessions(history.historyOwnerId(workspace), workspaceId);
            },
          });
          const bySession = new Map(live.map((record) => [record.sessionId, record]));
          return {
            refusal: {
              status: 429,
              body: {
                error: error.message,
                code: "quota_exceeded",
                quota: {
                  limit: error.limit,
                  // Each holder says what it is doing and since when, so the
                  // user can decide whether to wait, switch or release.
                  active: error.activeSessionIds.map((productSessionId) => {
                    const record = bySession.get(productSessionId);
                    return {
                      productSessionId,
                      name: names.get(productSessionId) ?? productSessionId,
                      ...(record
                        ? {
                            workspaceId: record.workspaceId,
                            state: hostStateOf(record.status, record.statusDetail),
                            lastActiveAt: record.lastActiveAt,
                            readyAt: record.readyAt,
                          }
                        : {}),
                    };
                  }),
                },
              },
            },
          };
        }
        if (error instanceof SandboxCapacityError) {
          return {
            refusal: {
              status: 503,
              body: {
                error: error.message,
                code: "sandbox_capacity",
                ...(error.limit !== undefined
                  ? {
                      quota: {
                        scope: "platform",
                        limit: error.limit,
                        activeCount: error.active ?? error.limit,
                        active: [],
                      },
                    }
                  : {}),
              },
            },
          };
        }
        const refusal = sandboxErrorRefusal(error);
        if (refusal) return { refusal: refusal as EligibilityRefusal };
        throw error;
      }
    };
    runtimeFor = async (binding) => {
      const stopping = sandboxBroker!.stoppingState(binding.sandboxId);
      if (stopping === "terminated") throw new SandboxStoppedError();
      if (stopping === "paused") throw new SandboxPausedError();
      const record = await store.get(binding.sandboxId);
      // The Gateway never wakes or creates a host. A sleeping host answers 409
      // and a released one 410; the browser then shows the conversation's COS
      // history with "已休眠", and only `continue` (sending a message / 唤醒)
      // brings it back. Silent wakes here used to steal another conversation's
      // slot whenever a stale tab polled (the wake-on-open ping-pong).
      if (!record || record.status === "terminated" || record.status === "failed" || record.status === "releasing" || record.statusDetail === "releasing") {
        throw new SandboxStoppedError();
      }
      if (record.status === "creating") {
        throw new SandboxError("This conversation's host is still starting", "sandbox_starting", 409);
      }
      if (record.status === "paused" || record.status === "pausing" || record.statusDetail === "pausing" || !record.endpoint) {
        throw new SandboxPausedError();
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
        expectWebSearch: Boolean(config.WSA_SECRET_ID && config.WSA_SECRET_KEY && config.RELAY_KEY),
        baseUrl: record.endpoint,
        sandboxId: record.id,
        pin: record.runtimePin ?? runtime.pin,
        extraHeaders,
      };
    };
  }

  const onTurnStart: AppDeps["onTurnStart"] = sandboxBroker
    ? async ({ productSessionId }) => {
        await sandboxBroker!.markBusy(productSessionId);
      }
    : undefined;
  const onTurnEnd: AppDeps["onTurnEnd"] = sandboxBroker
    ? async ({ productSessionId }) => {
        await sandboxBroker!.markIdle(productSessionId);
      }
    : undefined;
  const onRuntimeUnreachable: AppDeps["onRuntimeUnreachable"] = sandboxBroker
    ? async ({ productSessionId }) => {
        await sandboxBroker!.reportUnreachable(productSessionId).catch(() => undefined);
      }
    : undefined;

  const productSessionExists: AppDeps["productSessionExists"] = (input) =>
    historyStore.sessionExists(input.ownerUserId, input.workspaceId, input.productSessionId);

  /** The COS copy of the OpenCode transcript, used to continue the same session. */
  const loadOpenCodeTranscript: AppDeps["loadOpenCodeTranscript"] = async (input) => {
    try {
      const record = await historyStore.getSession(input.ownerUserId, input.workspaceId, input.productSessionId);
      const messages = record.opencode?.messages ?? [];
      const sessionId = openCodeSessionId(messages);
      if (!sessionId || messages.length === 0) return null;
      return { sessionId, messages: messages.map(messageForImport) };
    } catch {
      return null;
    }
  };

  const loadHistoryRecord: AppDeps["loadHistoryRecord"] = async (input) => {
    try {
      return await historyStore.getSession(input.ownerUserId, input.workspaceId, input.productSessionId);
    } catch {
      return null;
    }
  };

  const { createSessionLauncher } = await import("./binding/session-launcher");
  const { createGatewayTurnRunner } = await import("./gateway/turn-runner");
  const { createRuntimeRestoreStore, injectL1ContextToSession } = await import("./history/l1-context");
  const restoreNotes = createRuntimeRestoreStore();
  const sessionLauncher = createSessionLauncher({
    runtime,
    runtimeFor,
    runtimeSessions,
    loadHistoryRecord,
    injectContext: injectL1ContextToSession,
    restoreNotes,
  });
  const turnRunner = createGatewayTurnRunner({
    runtime,
    runtimeFor,
    onRuntimeUnreachable,
    onTurnStart,
    onTurnEnd,
    onTurnProgress,
  });

  if (sandboxBroker && sandboxEventHub) {
    const hub = sandboxEventHub;
    const broker = sandboxBroker;
    const queueStoreRef = sandboxQueueStore;
    const broadcastStateChange = (userId: string | null, reason: string) => {
      // A failed capacity refresh is retried on the next change or poll.
      void hub.refreshCapacity(() => broker.platformCapacity()).catch(() => undefined);
      if (!userId) {
        hub.publishAll(reason);
        return;
      }
      if (!queueStoreRef) {
        hub.publishUser(userId, reason);
        return;
      }
      void queueStoreRef
        .listActiveAll()
        .then(
          (active) => {
            if (active.length === 0) {
              hub.publishUser(userId, reason);
              return;
            }
            const users = new Set<string>([userId]);
            for (const item of active) users.add(item.userId);
            hub.publishUsers(users, reason);
          },
          () => hub.publishUser(userId, reason),
        );
    };
    sandboxBroker.setStateChangeHook(broadcastStateChange);
  }

  let sandboxQueueDispatcher: SandboxQueueDispatcher | undefined;
  if (sandboxBroker && sandboxStoreForQueue && sandboxQueueStore) {
    const [{ SandboxQueueDispatcher }, { DOCKER_CONTAINER_WORKDIR }] = await Promise.all([
      import("./broker/queue-dispatcher"),
      import("./broker/providers/docker"),
    ]);
    const hub = sandboxEventHub;
    const queueStoreRef = sandboxQueueStore;
    sandboxQueueDispatcher = new SandboxQueueDispatcher({
      broker: sandboxBroker,
      sandboxStore: sandboxStoreForQueue,
      queueStore: sandboxQueueStore,
      runtimeSessions,
      sessionLauncher,
      turnRunner,
      runtimePin: runtime.pin,
      sandboxDirectory: sandboxWorkdir(brokerConfig.provider, DOCKER_CONTAINER_WORKDIR),
      runtimeEnv: sandboxRuntimeEnv(config),
      createTimeoutSec: brokerConfig.createTimeoutSec,
      onQueueChange: hub
        ? (userId, reason) => {
            if (!userId) {
              hub.publishAll(reason);
              return;
            }
            void queueStoreRef
              .listActiveAll()
              .then(
                (active) => {
                  const users = new Set<string>([userId]);
                  for (const item of active) users.add(item.userId);
                  hub.publishUsers(users, reason);
                },
                () => hub.publishUser(userId, reason),
              );
          }
        : undefined,
      checkEligibility: async ({ userId, workspaceId, productSessionId }) =>
        billing.checkBillingEligibility({
          auth: {
            user: {
              id: userId,
              email: "",
              name: userId,
              role: "user",
              isActive: true,
              lastLoginAt: null,
              createdAt: "",
              updatedAt: "",
            },
            session: { id: "queue-dispatch", expiresAt: "" },
            token: "",
          },
          workspaceId,
          productSessionId,
        }),
      productSessionExists,
      getSessionName: async ({ ownerUserId, workspaceId, productSessionId }) => {
        const list = await historyStore.peekSessions(ownerUserId, workspaceId);
        return list.find((item) => item.id === productSessionId)?.name ?? null;
      },
      renameSession: async ({ ownerUserId, workspaceId, productSessionId, name }) => {
        await historyStore.renameSession(ownerUserId, workspaceId, productSessionId, name);
      },
    });
    sandboxBroker.setQueueHooks({
      onSlotAvailable: () => sandboxQueueDispatcher!.kick(),
      checkQueueAhead: (ctx) => sandboxQueueDispatcher!.checkQueueAhead(ctx),
    });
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
    productSessionExists,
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
    describeHost: sandboxBroker
      ? async (productSessionId) => {
          const { hostStateOf } = await import("./broker/host-state");
          const record = await sandboxBroker!.hostOf(productSessionId);
          return record
            ? { state: hostStateOf(record.status, record.statusDetail), lastActiveAt: record.lastActiveAt }
            : null;
        }
      : undefined,
    sessionNames: sandboxBroker
      ? (authContext, hosts) =>
          historyStore.getSessionNamesByIds?.(authContext.user.id, hosts.map((host) => host.sessionId)) ??
          activeSessionNames({
            sessionIds: hosts.map((host) => host.sessionId),
            sandboxes: async () => hosts,
            listSessions: async (workspaceId) => {
              const workspace = await access.findOwnedWorkspace(authContext, workspaceId);
              if (!workspace) return [];
              return historyStore.peekSessions(history.historyOwnerId(workspace), workspaceId);
            },
          })
      : undefined,
    onTurnStart,
    onTurnEnd,
    onRuntimeUnreachable,
    uploadWorkspaceCsv,
    sandboxBroker,
    telemetry: {
      mode: telemetryConfig.mode,
      env: telemetryConfig.env,
      batcher: telemetryBatcher,
    },
    sandboxQueueStore,
    sandboxQueueDispatcher,
    sandboxEventHub,
    sessionLauncher,
    turnRunner,
    loadOpenCodeTranscript,
    loadHistoryRecord,
    restoreNotes,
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

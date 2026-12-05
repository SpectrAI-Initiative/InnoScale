import type { FastifyRequest } from "fastify";
import type { AuthContext } from "@/types/auth";
import type { Config } from "./config";
import type { RuntimeSessionStore } from "./runtime-sessions";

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
}

/**
 * Why the control plane refuses to start a runtime for a caller: Billing's
 * decision (402) or the sandbox limit (429). The body is what the browser
 * receives; the frontend classifies by its `code` field first.
 */
export interface EligibilityRefusal {
  status: 402 | 429;
  body: Record<string, unknown>;
}

/**
 * Everything the control plane needs from the outside. `index.ts` wires the
 * real implementations (MySQL, COS, the workspace rules); tests and the smoke
 * run pass in-memory ones.
 */
export interface AppDeps {
  authenticate(request: FastifyRequest): Promise<AuthContext | null>;
  runtimeSessions: RuntimeSessionStore;
  /** The workspace's folder and owner when the caller may use it, else null. */
  resolveWorkspace(auth: AuthContext, workspaceId: string): Promise<WorkspaceBinding | null>;
  /** Whether the product session exists in the workspace's Agent History. */
  productSessionExists(input: {
    ownerUserId: string;
    workspaceId: string;
    productSessionId: string;
  }): Promise<boolean>;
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

/**
 * The real dependencies. Imported only when AGENT_RUNTIME=opencode, so the
 * relay alone can still start without a database or COS configuration.
 */
export async function createProductionDeps(config: Config): Promise<AppDeps> {
  const [auth, access, history, sessions] = await Promise.all([
    import("./auth"),
    import("@/lib/auth/workspace-access"),
    import("@/lib/storage/agent-history"),
    import("./runtime-sessions"),
  ]);
  const historyStore = history.getAgentHistoryStore();

  return {
    authenticate: auth.authenticateRequest,
    runtimeSessions: sessions.mysqlRuntimeSessions,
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
    runtime: runtimeTargetFromConfig(config),
    async checkEligibility(input) {
      const { checkBillingEligibility } = await import("./billing/eligibility");
      return checkBillingEligibility(input);
    },
  };
}

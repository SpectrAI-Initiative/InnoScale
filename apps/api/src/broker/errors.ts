/** Errors the control plane maps straight to HTTP responses. */
export class SandboxError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Per-user concurrency cap reached (限免期每用户最多 2 台). */
export class SandboxQuotaExceededError extends SandboxError {
  constructor(readonly limit: number, readonly activeSessionIds: string[]) {
    super(
      `At most ${limit} agent sandboxes can run at the same time. End one of your running agents and try again.`,
      "sandbox_quota_exceeded",
      429,
    );
  }
}

/** Platform-wide instance cap reached; not the user's fault. */
export class SandboxCapacityError extends SandboxError {
  constructor(message = "No sandbox capacity is available right now. Try again shortly.") {
    super(message, "sandbox_capacity", 503);
  }
}

/** Recent sandbox creations fail too often; cold creates are paused. */
export class SandboxCircuitOpenError extends SandboxError {
  constructor(readonly retryAfterSec: number) {
    super(
      "Sandbox creation is temporarily paused after repeated failures. Try again shortly.",
      "sandbox_circuit_open",
      503,
    );
  }
}

export class SandboxProviderError extends SandboxError {
  constructor(message: string, readonly cause?: unknown, code = "sandbox_provider_error") {
    super(message, code, 502);
  }
}

/** AGS account paused instance quota exhausted or pausing disabled. */
export class SandboxPausedQuotaError extends SandboxProviderError {
  constructor(
    message = "AGS paused sandbox instance quota exceeded and no reclaimable paused instances could be stopped.",
    cause?: unknown,
  ) {
    super(message, cause, "sandbox_paused_quota_exceeded");
  }
}

export class SandboxNotFoundError extends SandboxError {
  constructor(message = "Sandbox not found") {
    super(message, "sandbox_not_found", 404);
  }
}

/** The session is already bound to another user's sandbox. */
export class SandboxOwnershipError extends SandboxError {
  constructor() {
    super("This agent session belongs to another account", "sandbox_forbidden", 403);
  }
}

/** Release refused because the L2 checkpoint failed (pass force to override). */
export class SandboxCheckpointError extends SandboxError {
  constructor(message: string, readonly cause?: unknown, code = "sandbox_checkpoint_failed") {
    super(message, code, 409);
  }
}

/** AGS account snapshot quota exhausted even after LRU eviction (U59). */
export class SandboxSnapshotQuotaError extends SandboxCheckpointError {
  constructor(
    message = "Cloud snapshot quota is full and no reclaimable InnoScale snapshots could be evicted. Free snapshots or raise the AGS snapshot quota.",
    cause?: unknown,
  ) {
    super(message, cause, "sandbox_snapshot_quota_exceeded");
  }
}

export class SandboxConfigError extends SandboxError {
  constructor(message: string) {
    super(message, "sandbox_config_error", 500);
  }
}

export class SandboxDisabledError extends SandboxError {
  constructor() {
    super("Agent sandboxes are disabled on this deployment", "sandbox_disabled", 503);
  }
}

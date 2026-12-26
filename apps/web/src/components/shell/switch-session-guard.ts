/** Free-period cap. Same number as the broker's FREE_PERIOD_MAX_PER_USER. */
export const SANDBOX_QUOTA_LIMIT = 2;

const QUOTA_ACTIVE = new Set(["creating", "bound", "busy"]);

export function shouldConfirmSessionSwitch(
  _reasoning: boolean,
  _quotaFull: boolean,
  _currentId: string | null | undefined,
  _nextId: string,
): boolean {
  // Opening another session only views its COS history and never starts or
  // wakes a host, so switching never steals a slot from a running turn and
  // in-flight turns keep running in their sandbox in the background.
  return false;
}

export function countActiveSandboxes(sandboxes: { status?: string }[]): number {
  return sandboxes.filter((sandbox) => sandbox.status && QUOTA_ACTIVE.has(sandbox.status)).length;
}

export async function readSandboxQuota(
  fetchImpl: typeof fetch = fetch,
): Promise<{ used: number; limit: number } | null> {
  try {
    const response = await fetchImpl("/api/sandbox/me", {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (!response.ok) return null;
    const body = await response.json() as { sandboxes?: { status?: string }[] };
    return { used: countActiveSandboxes(body.sandboxes ?? []), limit: SANDBOX_QUOTA_LIMIT };
  } catch {
    return null;
  }
}

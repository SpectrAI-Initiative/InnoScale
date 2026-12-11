/** Token counters exposed by OpenCode's `/api/session/:id` response. */
export interface SessionTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

/** A session snapshot: cumulative counters plus the completion timestamp. */
export interface SessionUsage {
  tokens: SessionTokens;
  /** Epoch ms at which the runtime last went idle (turn finished), or 0. */
  idle: number;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** Parse the token counters from an OpenCode session document. */
export function readSessionTokens(json: unknown): SessionTokens | null {
  return readSessionUsage(json)?.tokens ?? null;
}

/** Parse counters and the idle timestamp from an OpenCode session document. */
export function readSessionUsage(json: unknown): SessionUsage | null {
  if (!json || typeof json !== "object") return null;
  const data = (json as { data?: unknown }).data;
  if (!data || typeof data !== "object") return null;
  const tokens = (data as { tokens?: unknown }).tokens;
  if (!tokens || typeof tokens !== "object") return null;
  const t = tokens as Record<string, unknown>;
  const cache = t.cache && typeof t.cache === "object" ? (t.cache as Record<string, unknown>) : {};
  const rawTime = (data as { time?: unknown }).time;
  const time = rawTime && typeof rawTime === "object" ? (rawTime as Record<string, unknown>) : {};
  const idle = typeof time.idle === "number" && Number.isFinite(time.idle) ? time.idle : 0;
  return {
    tokens: {
      input: count(t.input),
      output: count(t.output),
      reasoning: count(t.reasoning),
      cache: { read: count(cache.read), write: count(cache.write) },
    },
    idle,
  };
}

/**
 * Billable tokens for one turn, matching the platform's existing tariff base
 * (`usageTokens` in src/lib/billing/model.ts): input + output, where reasoning
 * tokens are part of output. OpenCode reports cache reads/writes separately and
 * they are excluded here: a session re-reads its whole history as cache each
 * turn, so including them would overcharge by orders of magnitude. The upstream
 * provider bills cached reads at a fraction of the price and the platform does
 * not model that subclass, so the conservative, consistent base is fresh tokens.
 */
export function totalTokens(t: SessionTokens): number {
  return t.input + t.output + t.reasoning;
}

/** Positive delta of two cumulative snapshots, clamped at zero. */
export function tokenDelta(before: SessionTokens, after: SessionTokens): SessionTokens {
  return {
    input: Math.max(0, after.input - before.input),
    output: Math.max(0, after.output - before.output),
    reasoning: Math.max(0, after.reasoning - before.reasoning),
    cache: {
      read: Math.max(0, after.cache.read - before.cache.read),
      write: Math.max(0, after.cache.write - before.cache.write),
    },
  };
}


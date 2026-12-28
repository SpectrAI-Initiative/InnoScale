/**
 * Read-time attribution for the billing ledger.
 *
 * Ledger rows written by the OpenCode gateway carry `reason = opencode:<sid>`
 * (a raw runtime session id that means nothing to a user). This module resolves
 * that id back to a human-readable conversation name at read time, so:
 *   - historical rows are labelled automatically (no backfill migration), and
 *   - the write path / gateway is never touched.
 *
 * Conversations and Deep Research already write friendly reasons
 * (`文献库 · 研究构思`, `Deep Research · <title>`) and pass through unchanged.
 *
 * Every external lookup is best-effort: if the mapping or COS index cannot be
 * read, the original reason is kept rather than failing the whole usage view.
 */

import { eq, or, sql } from "drizzle-orm";
import { db as businessDb } from "@/lib/db";
import { agentRuntimeSessions } from "@/lib/db/schema";

const OPENCODE_PREFIX = "opencode:";

type LedgerLike = { reason: string | null };

type Binding = {
  opencodeSessionId: string | null;
  opencodeSessionIds: string;
  productSessionId: string;
  ownerUserId: string;
  workspaceId: string;
};

/** Resolve `opencode:<sid>` reasons to `对话 · <name>` in place (new array). */
export async function enrichLedgerAttribution<T extends LedgerLike>(rows: T[]): Promise<T[]> {
  const sidSet = new Set<string>();
  for (const row of rows) {
    const reason = row.reason;
    if (typeof reason === "string" && reason.startsWith(OPENCODE_PREFIX)) {
      const sid = reason.slice(OPENCODE_PREFIX.length).trim();
      if (sid) sidSet.add(sid);
    }
  }
  if (sidSet.size === 0) return rows;

  try {
    const sids = [...sidSet];
    // A product session may spawn multiple runtime sessions; the gateway bills
    // whichever one answered, so match both the canonical id and the JSON list.
    const conditions = sids.flatMap((sid) => [
      eq(agentRuntimeSessions.opencodeSessionId, sid),
      sql`${agentRuntimeSessions.opencodeSessionIds} like ${`%"${sid}"%`}`,
    ]);
    const bindings: Binding[] = await businessDb
      .select({
        opencodeSessionId: agentRuntimeSessions.opencodeSessionId,
        opencodeSessionIds: agentRuntimeSessions.opencodeSessionIds,
        productSessionId: agentRuntimeSessions.productSessionId,
        ownerUserId: agentRuntimeSessions.ownerUserId,
        workspaceId: agentRuntimeSessions.workspaceId,
      })
      .from(agentRuntimeSessions)
      .where(or(...conditions));

    if (bindings.length === 0) return rows;

    // sid -> binding (first match wins). The canonical id and every id in the
    // JSON list all point back to the same product session.
    const sidToBinding = new Map<string, Binding>();
    for (const binding of bindings) {
      const ids = new Set<string>();
      if (binding.opencodeSessionId) ids.add(binding.opencodeSessionId);
      try {
        const parsed = JSON.parse(binding.opencodeSessionIds || "[]");
        if (Array.isArray(parsed)) for (const id of parsed) if (typeof id === "string") ids.add(id);
      } catch {
        // ignore a malformed id list; the canonical id may still match
      }
      for (const id of ids) if (!sidToBinding.has(id)) sidToBinding.set(id, binding);
    }

    // Load each workspace's session index once, read-only, then build a
    // productSessionId -> name map for that workspace.
    const { getAgentHistoryStore } = await import("@/lib/storage/agent-history");
    const store = getAgentHistoryStore();
    const namesByWorkspace = new Map<string, Promise<Map<string, string>>>();
    for (const binding of bindings) {
      const key = `${binding.ownerUserId}:${binding.workspaceId}`;
      if (!namesByWorkspace.has(key)) {
        namesByWorkspace.set(key, store.peekSessions(binding.ownerUserId, binding.workspaceId)
          .then((sessions) => new Map(sessions.map((s) => [s.id, s.name])))
          .catch(() => new Map<string, string>()));
      }
    }
    await Promise.all([...namesByWorkspace.values()]);

    // sid -> human-readable name
    const sidToName = new Map<string, string>();
    for (const [sid, binding] of sidToBinding) {
      const names = await namesByWorkspace.get(`${binding.ownerUserId}:${binding.workspaceId}`);
      const name = names?.get(binding.productSessionId);
      if (name) sidToName.set(sid, name);
    }

    return rows.map((row) => {
      const reason = row.reason;
      if (typeof reason !== "string" || !reason.startsWith(OPENCODE_PREFIX)) return row;
      const sid = reason.slice(OPENCODE_PREFIX.length).trim();
      const name = sidToName.get(sid);
      return name ? { ...row, reason: `对话 · ${name}` } as T : row;
    });
  } catch (error) {
    // Attribution is cosmetic; never break the usage page over it.
    console.error("[billing] ledger attribution failed", error);
    return rows;
  }
}

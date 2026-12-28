export interface SandboxHubEvent {
  version: number;
  reason: string;
}

export type SandboxHubListener = (event: SandboxHubEvent) => void;

/**
 * Per-process user-scoped pub/sub hub backing `GET /api/sandbox/events` SSE.
 * Maintains a strictly monotonic version counter so browsers can ignore stale
 * polling responses that arrive after a newer SSE push.
 */
export class SandboxEventHub {
  private version = 0;
  private blocked = false;
  private checking = false;
  private dirty = false;
  private readonly listenersByUser = new Map<string, Set<SandboxHubListener>>();

  /** An idle tenant has no personal event when other users take the final
   * slot. Invalidate every subscriber only when admission actually flips.
   * Each stream still builds its own authenticated overview. */
  async refreshCapacity(read: () => Promise<{ activeCount: number; limit: number; idleCount: number }>) {
    if (!this.connectionCount()) return;
    if (this.checking) {
      this.dirty = true;
      return;
    }
    this.checking = true;
    try {
      do {
        this.dirty = false;
        const capacity = await read();
        const blocked = capacity.activeCount >= capacity.limit && capacity.idleCount === 0;
        if (this.blocked !== blocked) {
          this.blocked = blocked;
          this.publishAll("platform_availability");
        }
      } while (this.dirty);
    } finally {
      this.checking = false;
    }
  }

  currentVersion(): number {
    return this.version;
  }

  connectionCount(userId?: string): number {
    if (userId !== undefined) {
      return this.listenersByUser.get(userId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listenersByUser.values()) total += set.size;
    return total;
  }

  subscribe(userId: string, listener: SandboxHubListener): () => void {
    let set = this.listenersByUser.get(userId);
    if (!set) {
      set = new Set();
      this.listenersByUser.set(userId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listenersByUser.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listenersByUser.delete(userId);
    };
  }

  publishUser(userId: string, reason: string): number {
    const version = ++this.version;
    const listeners = this.listenersByUser.get(userId);
    if (listeners) {
      const payload: SandboxHubEvent = { version, reason };
      for (const listener of [...listeners]) {
        try {
          listener(payload);
        } catch {
          // Listener errors must never disrupt sibling subscribers.
        }
      }
    }
    return version;
  }

  publishUsers(userIds: Iterable<string>, reason: string): number {
    const version = ++this.version;
    const seen = new Set<string>();
    const payload: SandboxHubEvent = { version, reason };
    for (const userId of userIds) {
      if (!userId || seen.has(userId)) continue;
      seen.add(userId);
      const listeners = this.listenersByUser.get(userId);
      if (!listeners) continue;
      for (const listener of [...listeners]) {
        try {
          listener(payload);
        } catch {
          // Listener errors must never disrupt sibling subscribers.
        }
      }
    }
    return version;
  }

  publishAll(reason: string): number {
    const version = ++this.version;
    const payload: SandboxHubEvent = { version, reason };
    for (const listeners of this.listenersByUser.values()) {
      for (const listener of [...listeners]) {
        try {
          listener(payload);
        } catch {
          // Listener errors must never disrupt sibling subscribers.
        }
      }
    }
    return version;
  }
}

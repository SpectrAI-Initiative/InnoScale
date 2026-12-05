/**
 * Timers of the mock. The scripted conversation and the scenarios that change
 * state after a while run on this scheduler, so tests can drive time
 * deterministically instead of waiting in real time.
 */
export interface MockScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realScheduler: MockScheduler = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Entry {
  at: number;
  callback: () => void;
  cancelled: boolean;
}

export interface ManualScheduler extends MockScheduler {
  /** The scheduler's own clock; pass it as `now` to the mock so both agree. */
  now(): number;
  /** Moves the clock forward and runs every callback that becomes due, in order. */
  advance(ms: number): Promise<void>;
  /** Runs what is due right now. */
  flush(): Promise<void>;
}

export function createManualScheduler(initialTime = 10_000): ManualScheduler {
  let clock = initialTime;
  const entries: Entry[] = [];

  async function runDue(target: number): Promise<void> {
    for (;;) {
      let next: Entry | undefined;
      for (const entry of entries) {
        if (entry.cancelled || entry.at > target) continue;
        if (!next || entry.at < next.at) next = entry;
      }
      if (!next) return;
      entries.splice(entries.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.callback();
      // Let promise callbacks (stream readers) observe what the callback emitted.
      await Promise.resolve();
      await Promise.resolve();
    }
  }

  return {
    now: () => clock,
    setTimeout: (callback, ms) => {
      const entry: Entry = { at: clock + Math.max(0, ms), callback, cancelled: false };
      entries.push(entry);
      return entry;
    },
    clearTimeout: (handle) => {
      const entry = handle as Entry | undefined;
      if (entry) entry.cancelled = true;
    },
    async advance(ms) {
      const target = clock + ms;
      await runDue(target);
      // Time passes even when nothing was scheduled for it.
      clock = Math.max(clock, target);
    },
    flush: () => runDue(clock),
  };
}

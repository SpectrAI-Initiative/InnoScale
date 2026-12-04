/**
 * Rolling-window breaker for cold creates (Sandbox 需求 §6.3: 滚动失败率 > 5% →
 * 熔断冷扩并告警). Per process: each app instance protects its own calls.
 */
export interface BreakerOptions {
  windowSec: number;
  minSamples: number;
  failureRate: number;
  cooldownSec: number;
}

export class CircuitBreaker {
  private samples: Array<{ at: number; ok: boolean }> = [];
  private openUntil = 0;

  constructor(
    private readonly options: BreakerOptions,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds until creates are allowed again, or 0 when closed. */
  retryAfterSec(): number {
    const remaining = this.openUntil - this.now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  isOpen(): boolean {
    return this.retryAfterSec() > 0;
  }

  record(ok: boolean): { opened: boolean } {
    const now = this.now();
    this.samples.push({ at: now, ok });
    const cutoff = now - this.options.windowSec * 1000;
    this.samples = this.samples.filter((s) => s.at >= cutoff);
    if (ok || this.isOpen() || this.samples.length < this.options.minSamples) {
      return { opened: false };
    }
    const failures = this.samples.filter((s) => !s.ok).length;
    if (failures / this.samples.length > this.options.failureRate) {
      this.openUntil = now + this.options.cooldownSec * 1000;
      // Start the next window clean so one old burst cannot re-open it.
      this.samples = [];
      return { opened: true };
    }
    return { opened: false };
  }
}

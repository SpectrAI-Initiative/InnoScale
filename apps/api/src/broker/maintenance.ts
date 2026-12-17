import { beginMaintenance, endMaintenance } from "../drain";
import type { SandboxBroker } from "./broker";

export interface MaintenanceOptions {
  /** Idle reclaim + periodic checkpoints. */
  intervalSec?: number;
  /** Orphan reconciliation runs on every Nth pass (provider list calls cost more). */
  reconcileEvery?: number;
  onError?: (error: unknown) => void;
}

export interface MaintenanceHandle {
  /** Stop the timer and wait for a pass in progress to finish. */
  stop(): Promise<void>;
}

/**
 * Start the broker's background maintenance. Call once when the control
 * plane starts:
 *
 *   const maintenance = startBrokerMaintenance(broker);
 *   app.addHook("onClose", () => maintenance.stop());
 *
 * Safe to start on every app instance: a MySQL lock lets one pass run at a time.
 */
export function startBrokerMaintenance(broker: SandboxBroker, options: MaintenanceOptions = {}): MaintenanceHandle {
  const intervalMs = (options.intervalSec ?? 60) * 1000;
  const reconcileEvery = Math.max(1, options.reconcileEvery ?? 5);
  const onError =
    options.onError ?? ((error: unknown) => console.error("[sandbox-broker] maintenance pass failed", error));
  let pass = 0;
  let running: Promise<void> | null = null;
  let stopped = false;

  const tick = () => {
    if (stopped || running || !beginMaintenance()) return; // never overlap passes
    pass += 1;
    running = broker
      .runMaintenance({ reconcile: pass % reconcileEvery === 1 || reconcileEvery === 1 })
      .then(() => undefined, onError)
      .finally(() => {
        endMaintenance();
        running = null;
      });
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  // First pass right away: reconcile after a restart before users arrive.
  tick();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

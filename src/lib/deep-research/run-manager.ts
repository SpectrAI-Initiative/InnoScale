import { updateSession } from "./event-store";
import { billingGate } from "@/lib/runtime/billing-contract/default";
import { runDeepResearch, resumeAfterConfirmation } from "./orchestrator";
import type { ConfirmationOutcome } from "./types";

class DeepResearchRunManager {
  private activeRuns = new Map<
    string,
    { abort: AbortController; promise: Promise<void> }
  >();

  /**
   * Start a new orchestrator run for the given session.
   * Returns false if a run is already active for this session.
   */
  startRun(sessionId: string): boolean {
    if (this.activeRuns.has(sessionId)) {
      return false;
    }

    const abort = new AbortController();
    const promise = billingGate.withResearchBilling(sessionId, () => runDeepResearch(sessionId, abort.signal)).catch(async (error: unknown) => {
      console.error("Deep Research billing/run failure", error);
      try { await updateSession(sessionId, { status: "failed", error: error instanceof Error ? error.message : "Research run failed" }); }
      catch (persistError) { console.error("Could not persist research failure", persistError); }
    }).finally(() => {
      this.activeRuns.delete(sessionId);
    });

    this.activeRuns.set(sessionId, { abort, promise });
    return true;
  }

  /**
   * Resume after user confirmation. The main brain interprets
   * the user's feedback and dispatches the next step.
   * Returns false if a run is already active for this session.
   */
  resumeAfterConfirmation(
    sessionId: string,
    nodeId: string,
    outcome: ConfirmationOutcome,
    feedback?: string
  ): boolean {
    if (this.activeRuns.has(sessionId)) {
      return false;
    }

    const abort = new AbortController();
    const promise = billingGate.withResearchBilling(sessionId, () => resumeAfterConfirmation(
      sessionId,
      nodeId,
      outcome,
      feedback,
      abort.signal
    )).catch(async (error: unknown) => {
      console.error("Deep Research billing/run failure", error);
      try { await updateSession(sessionId, { status: "failed", error: error instanceof Error ? error.message : "Research run failed" }); }
      catch (persistError) { console.error("Could not persist research failure", persistError); }
    }).finally(() => {
      this.activeRuns.delete(sessionId);
    });

    this.activeRuns.set(sessionId, { abort, promise });
    return true;
  }

  /**
   * Abort a running session.
   */
  abortRun(sessionId: string): void {
    const run = this.activeRuns.get(sessionId);
    if (run) {
      run.abort.abort();
      this.activeRuns.delete(sessionId);
    }
  }

  /**
   * Check if a session has an active orchestrator run.
   */
  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }
}

export const runManager = new DeepResearchRunManager();

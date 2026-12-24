import { useLocale } from "@/i18n";
import { HostDot } from "./host-capsule";
import { hostCopy, type DisplayHostState } from "./host-copy";
import { useHostOverview } from "./host-overview-context";
import "./host-overview.css";

interface HostStripProps {
  productSessionId: string;
  /** What the runtime answer said, used until the shared overview knows better. */
  fallbackState?: DisplayHostState | null;
  /** Put this conversation's idle host to sleep (frees a slot). */
  onSleep?: () => void;
}

/**
 * One thin line above the conversation: what this conversation's host is
 * doing and how many of the user's slots are taken. It is the always-visible
 * answer to "is my task still running / why can't I start another one".
 */
export function HostStrip({ productSessionId, fallbackState, onSleep }: HostStripProps) {
  const zh = useLocale() === "zh";
  const { supported, overview, hostOf } = useHostOverview();
  if (!supported) return null;
  const host = hostOf(productSessionId);
  const state: DisplayHostState =
    (fallbackState === "queued" || fallbackState === "starting") &&
    (!host || host.state === "sleeping" || host.state === "none")
      ? fallbackState
      : (host?.state ?? fallbackState ?? "none");
  const copy = hostCopy(state, zh);
  const full = overview ? overview.activeCount >= overview.limit : false;
  return (
    <div className="host-strip" data-testid="host-strip" data-host-state={state}>
      <HostDot state={state} />
      <span className="host-strip-label">{zh ? `主机${copy.label}` : `Host ${copy.label.toLowerCase()}`}</span>
      <span className="host-strip-hint">{copy.hint}</span>
      {state === "idle" && onSleep && (
        <button type="button" onClick={onSleep} data-testid="host-strip-sleep">{zh ? "休眠以释放名额" : "Sleep to free a slot"}</button>
      )}
      {overview && (
        <span className={`host-strip-slots${full ? " is-full" : ""}`}>
          {zh ? `已用 ${overview.activeCount}/${overview.limit}` : `${overview.activeCount}/${overview.limit} in use`}
        </span>
      )}
    </div>
  );
}

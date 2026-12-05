import { SandboxConfigError } from "./errors";
import type { SandboxTier, SandboxTierId } from "./types";

/**
 * 限免期只开放 general：4 vCPU / 8 GiB / 10 GiB 系统盘（Sandbox 需求 §3.4–3.5）。
 * Larger or custom tiers are a separate requirement; do not add them here.
 */
export const GENERAL_TIER: Readonly<SandboxTier> = Object.freeze({
  id: "general",
  cpu: 4,
  memoryMiB: 8 * 1024,
  diskGiB: 10,
});

const TIERS: Record<SandboxTierId, Readonly<SandboxTier>> = { general: GENERAL_TIER };

export function resolveTier(id: string | undefined): Readonly<SandboxTier> {
  const tier = TIERS[(id ?? "general") as SandboxTierId];
  if (!tier) {
    throw new SandboxConfigError(`Unknown sandbox tier "${id}"; only "general" is available`);
  }
  return tier;
}

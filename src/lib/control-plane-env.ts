/**
 * Which control-plane process owns sandbox / runtime-session rows when several
 * stacks share one business database (pre + prod).
 *
 * Unset defaults to `prod` so existing rows and online deploys stay aligned.
 * Pre must set `CONTROL_PLANE_ENV=pre`; daily may use `daily`.
 */
export function readControlPlaneEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
  const raw = env.CONTROL_PLANE_ENV?.trim();
  return raw && raw.length > 0 ? raw : "prod";
}

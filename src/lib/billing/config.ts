import { PERIOD_FREE_CREDITS } from "./credits";
export function freeGrantPolicy(now = new Date()) {
  const enabled = process.env.BILLING_FREE_GRANT_ENABLED ?? "false";
  if (!["true", "false"].includes(enabled)) throw new Error("Invalid BILLING_FREE_GRANT_ENABLED");
  const until = process.env.BILLING_FREE_GRANT_UNTIL;
  if (enabled === "true" && (!until || !Number.isFinite(Date.parse(until)) || !/(Z|[+-]\d{2}:\d{2})$/.test(until))) {
    throw new Error("BILLING_FREE_GRANT_UNTIL must be an explicit date");
  }
  const credits = Number(process.env.BILLING_PERIOD_FREE_CREDITS ?? PERIOD_FREE_CREDITS);
  if (!Number.isSafeInteger(credits) || credits <= 0) throw new Error("Invalid BILLING_PERIOD_FREE_CREDITS");
  return { active: enabled === "true" && now.getTime() <= Date.parse(until!), until: until ?? null, credits };
}

import { createHmac, timingSafeEqual } from "node:crypto";

type Scope = [userId: string, workspaceId: string, sessionId: string | null];
export type AgentTurnUsage = { tokens: number; credits: number };

function signature(scope: Scope, runId: string, fields: number[]) {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("Strong AUTH_SECRET required");
  return createHmac("sha256", secret)
    .update(JSON.stringify(["agent-continuation", scope, runId, ...fields]))
    .digest();
}

export function issueContinuation(scope: Scope, runId: string, expires: number, remaining: number, usage: AgentTurnUsage) {
  const fields = [expires, remaining, usage.tokens, usage.credits];
  return `${fields.join(".")}.${signature(scope, runId, fields).toString("hex")}`;
}

export function verifyContinuation(scope: Scope, runId: string, value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f-]{36}$/.test(runId)) return null;
  // Legacy receipts contain no pending usage because their charges were already settled.
  const parts = /^(\d{13})\.(\d{1,3})(?:\.(\d{1,16})\.(\d{1,16}))?\.([0-9a-f]{64})$/.exec(value);
  if (!parts) return null;
  const [, deadline, steps, tokenCount, creditCount, hash] = parts;
  const [expires, remaining, tokens, credits] = [Number(deadline), Number(steps), Number(tokenCount ?? 0), Number(creditCount ?? 0)];
  if (expires <= Date.now() || remaining < 1 || remaining > 100
    || !Number.isSafeInteger(tokens) || !Number.isSafeInteger(credits)) return null;
  const fields = tokenCount === undefined ? [expires, remaining] : [expires, remaining, tokens, credits];
  if (!timingSafeEqual(Buffer.from(hash, "hex"), signature(scope, runId, fields))) return null;
  return { expires, remaining, usage: { tokens, credits } };
}

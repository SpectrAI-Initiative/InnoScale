import { z } from "zod";

const schema = z
  .object({
    HOST: z.string().min(1).default("0.0.0.0"),
    PORT: z.coerce.number().int().positive().default(8787),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace"])
      .default("info"),
    /** Mirrors the switch the Next app reads to refuse the legacy /api/agent route. */
    AGENT_RUNTIME: z.enum(["legacy", "opencode"]).default("legacy"),
    // Model relay: the only place that holds the provider key.
    RELAY_KEY: z.string().min(1).optional(),
    RELAY_UPSTREAM_API_KEY: z.string().min(1).optional(),
    RELAY_UPSTREAM_BASE_URL: z.string().url().optional(),
    // Rewrite `model` before forwarding, "from=to,from=to". Lets the runtime keep
    // one model name while the upstream (TokenHub vs the official API) uses another.
    RELAY_MODEL_MAP: z.string().optional(),
    // OpenCode runtime. One fixed sidecar until the Broker provides a sandbox per session.
    OPENCODE_BASE_URL: z.string().url().default("http://opencode:4096"),
    OPENCODE_PASSWORD: z.string().min(1).optional(),
    // Recorded in the mapping table.
    OPENCODE_SANDBOX_ID: z.string().min(1).default("static-sidecar"),
    OPENCODE_RUNTIME_PIN: z.string().min(1).default("2.1.4"),
    // Comma-separated tool actions the Gateway refuses in every runtime session,
    // appended as session rules after whatever the app sends.
    OPENCODE_FORCE_DENY: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.AGENT_RUNTIME !== "opencode") return;
    for (const name of [
      "OPENCODE_PASSWORD",
      "RELAY_KEY",
      "RELAY_UPSTREAM_API_KEY",
    ] as const) {
      if (!value[name]) {
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: `${name} is required when AGENT_RUNTIME=opencode`,
        });
      }
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // The relay reuses the provider settings the app already has in SSM/env.
  // Blank means unset, as in the Next app (`src/lib/ai/provider.ts`): an
  // empty `DEEPSEEK_BASE_URL=` line must not fail startup.
  const input = {
    ...env,
    RELAY_UPSTREAM_API_KEY: env.RELAY_UPSTREAM_API_KEY || env.DEEPSEEK_API_KEY || undefined,
    RELAY_UPSTREAM_BASE_URL:
      env.RELAY_UPSTREAM_BASE_URL || env.DEEPSEEK_BASE_URL || "https://tokenhub.tencentmaas.com/v1",
  };
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`[api] invalid configuration: ${details}`);
  }
  return parsed.data;
}

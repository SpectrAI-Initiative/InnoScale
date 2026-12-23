import { z } from "zod";

const schema = z
  .object({
    HOST: z.string().min(1).default("0.0.0.0"),
    PORT: z.coerce.number().int().positive().default(8787),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace"])
      .default("info"),
    /** Only OpenCode remains after I7. Unset defaults to opencode. */
    AGENT_RUNTIME: z.enum(["opencode"]).default("opencode"),
    // Model relay: the only place that holds the provider key.
    RELAY_KEY: z.string().min(1).optional(),
    RELAY_UPSTREAM_API_KEY: z.string().min(1).optional(),
    RELAY_UPSTREAM_BASE_URL: z.string().url().optional(),
    // Rewrite `model` before forwarding, "from=to,from=to". Lets the runtime keep
    // one model name while the upstream (TokenHub vs the official API) uses another.
    RELAY_MODEL_MAP: z.string().optional(),
    // Relay first-byte deadline + retries. Guards against a provider that accepts
    // a request then hangs silently (never responds, never closes).
    RELAY_FIRST_BYTE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    RELAY_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(2),
    // SCP Hub proxy: the only place that holds the SCP Hub key. Skills reach the
    // Hub through /scp/v1 with the credential the Broker already gave their
    // sandbox, so the key is never written into an image, a skill or a sandbox.
    SCP_HUB_API_KEY: z.string().min(1).optional(),
    SCP_HUB_BASE_URL: z.string().url().default("https://scp.intern-ai.org.cn/api/v1"),
    // A Hub tool call can run a model (ESMFold, docking); minutes, not seconds.
    SCP_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
    // Tencent WSA search proxy: the only place that holds the search credential.
    // The sandbox gate refuses every name the image's other two auth modes need
    // (TENCENT_WSA_API_KEY, TENCENT_WSA_SECRET_ID/KEY), so the gateway mode this
    // serves is the only one a sandbox can use. SearchPro is a global action:
    // the signer sends no region, because sending one returns UnsupportedRegion.
    WSA_SECRET_ID: z.string().min(1).optional(),
    WSA_SECRET_KEY: z.string().min(1).optional(),
    WSA_BASE_URL: z.string().url().default("https://wsa.tencentcloudapi.com"),
    SEARCH_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    // Let the sandbox present its credential in the URL. Needed only while the
    // image's search client can send it no other way; see SearchOptions.
    SEARCH_ALLOW_URL_CREDENTIAL: z
      .union([z.boolean(), z.enum(["0", "1", "true", "false"])])
      .default(false)
      .transform((value) => value === true || value === "1" || value === "true"),
    // OpenCode runtime. One fixed sidecar until the Broker provides a sandbox per session.
    OPENCODE_BASE_URL: z.string().url().default("http://opencode:4096"),
    OPENCODE_PASSWORD: z.string().min(1).optional(),
    // Recorded in the mapping table.
    OPENCODE_SANDBOX_ID: z.string().min(1).default("static-sidecar"),
    OPENCODE_RUNTIME_PIN: z.string().min(1).default("2.4.3"),
    // Comma-separated tool actions the Gateway refuses in every runtime session,
    // appended as session rules after whatever the app sends.
    OPENCODE_FORCE_DENY: z.string().optional(),
  })
  .superRefine((value, ctx) => {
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

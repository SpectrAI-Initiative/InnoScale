import { z } from "zod";
import type { TelemetryEnv, TelemetryMode } from "./types";

export interface ClsTargetConfig {
  scheme: "http" | "https";
  host: string;
  baseUrl: string;
  topicId: string;
  secretId: string;
  secretKey: string;
}

export interface TelemetryConfig {
  mode: TelemetryMode;
  env: TelemetryEnv;
  logDir: string;
  localLogMaxMb: number;
  cls?: ClsTargetConfig;
}

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

const bool = z.preprocess(
  emptyToUndefined,
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => v === "true" || v === "1"),
);

const isTelemetryEnv = (value: string): value is TelemetryEnv =>
  /^(?:daily|prod|pre(?:[1-9]\d*)?)$/.test(value);

const envSchema = z
  .object({
    TELEMETRY_MODE: z.preprocess(
      emptyToUndefined,
      z.enum(["off", "local", "cls"]).optional().default("off"),
    ),
    TELEMETRY_ENV: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .refine(isTelemetryEnv, { message: "expected daily, prod, pre or pre<N>" })
        .optional()
        .default("daily"),
    ),
    TELEMETRY_LOG_DIR: z.preprocess(
      emptyToUndefined,
      z.string().min(1).optional().default("/app/data/telemetry"),
    ),
    TELEMETRY_LOCAL_LOG_MAX_MB: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).optional().default(512),
    ),
    CLS_REGION: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    CLS_ENDPOINT: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    CLS_INTERNAL: bool,
    CLS_TOPIC_ID: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    CLS_SECRET_ID: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    CLS_SECRET_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  })
  .superRefine((value, ctx) => {
    if (value.TELEMETRY_MODE !== "cls") return;

    for (const key of ["CLS_TOPIC_ID", "CLS_SECRET_ID", "CLS_SECRET_KEY"] as const) {
      if (!value[key]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} is required when TELEMETRY_MODE=cls`,
        });
      }
    }

    if (!value.CLS_ENDPOINT && !value.CLS_REGION) {
      ctx.addIssue({
        code: "custom",
        path: ["CLS_REGION"],
        message: "CLS_REGION or CLS_ENDPOINT is required when TELEMETRY_MODE=cls",
      });
    }

    if (value.CLS_ENDPOINT) {
      try {
        resolveEndpoint(value.CLS_ENDPOINT);
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          path: ["CLS_ENDPOINT"],
          message: error instanceof Error ? error.message : "Invalid CLS_ENDPOINT",
        });
      }
    }
  });

export function resolveEndpoint(raw: string): { scheme: "http" | "https"; host: string; baseUrl: string } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported CLS_ENDPOINT protocol: ${url.protocol}`);
  }
  if (!url.host) {
    throw new Error("CLS_ENDPOINT must include a host");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error("CLS_ENDPOINT must not include a path");
  }
  const scheme = url.protocol === "http:" ? "http" : "https";
  return {
    scheme,
    host: url.host,
    baseUrl: `${scheme}://${url.host}`,
  };
}

/**
 * Parses telemetry environment variables. When `TELEMETRY_MODE=off` (default) or
 * `local`, blank `CLS_*` variables are ignored so smoke tests and default `.env`
 * templates never require Tencent Cloud credentials.
 */
export function readTelemetryConfig(env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`[telemetry] invalid configuration: ${details}`);
  }

  const data = parsed.data;
  let cls: ClsTargetConfig | undefined;
  if (data.TELEMETRY_MODE === "cls") {
    const endpoint = data.CLS_ENDPOINT
      ? resolveEndpoint(data.CLS_ENDPOINT)
      : resolveEndpoint(
          data.CLS_INTERNAL
            ? `${data.CLS_REGION}.cls.tencentyun.com`
            : `${data.CLS_REGION}.cls.tencentcs.com`,
        );
    cls = {
      ...endpoint,
      topicId: data.CLS_TOPIC_ID!,
      secretId: data.CLS_SECRET_ID!,
      secretKey: data.CLS_SECRET_KEY!,
    };
  }

  return {
    mode: data.TELEMETRY_MODE,
    env: data.TELEMETRY_ENV,
    logDir: data.TELEMETRY_LOG_DIR,
    localLogMaxMb: data.TELEMETRY_LOCAL_LOG_MAX_MB,
    ...(cls ? { cls } : {}),
  };
}

#!/usr/bin/env node
/* global console */
/**
 * Idempotently syncs frontend UI telemetry KeyValue fields into a Tencent Cloud CLS Topic index.
 *
 * Reads CLS_TOPIC_ID / CLS_REGION from --env-file (default: .env.docker.local) unless overridden
 * via --topic-id / --region. Credentials: see scripts/lib/tencent-cloud-api.mjs (resolveCredentials).
 * Never prints secret values.
 */
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { callClsApi, parseEnvFile, resolveCredentials } from "./lib/tencent-cloud-api.mjs";

const makeKeyValueSpec = (key, type = "text") => ({
  Key: key,
  Value: {
    Type: type,
    Tokenizer: "",
    SqlFlag: true,
    ContainZH: false,
    Alias: "",
  },
});

/**
 * 12 KeyValue index entries required by frontend `ui.button.clicked` events.
 * Tokenizer="" + ContainZH=false preserves exact matches, wildcard *term*, and SQL GROUP BY
 * while avoiding CLS API rejection on ContainZH=true without a tokenizer.
 */
export const UI_CLS_KEY_VALUES = [
  makeKeyValueSpec("event_source"),
  makeKeyValueSpec("action_id"),
  makeKeyValueSpec("ui_zone"),
  makeKeyValueSpec("ui_seq", "long"),
  makeKeyValueSpec("target_entity"),
  makeKeyValueSpec("target_action"),
  makeKeyValueSpec("target_id"),
  makeKeyValueSpec("route_pattern"),
  makeKeyValueSpec("shell_view"),
  makeKeyValueSpec("client_session_id"),
  makeKeyValueSpec("from_value"),
  makeKeyValueSpec("to_value"),
];

function printHelp() {
  console.log(
    [
      "Usage: node scripts/sync-cls-index.mjs [options]",
      "",
      "Options:",
      "  --env-file <path>   Env file containing CLS_TOPIC_ID / CLS_REGION (default: .env.docker.local)",
      "  --topic-id <uuid>   Override CLS_TOPIC_ID",
      "  --region <region>   Override CLS_REGION (default from env file or ap-shanghai)",
      "  --dry-run           Show missing fields without calling ModifyIndex",
      "  -h, --help          Show this help message",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const opts = {
    envFile: ".env.docker.local",
    topicId: "",
    region: "",
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--env-file" || arg === "--topic-id" || arg === "--region") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for ${arg}`);
      }
      if (arg === "--env-file") opts.envFile = next;
      if (arg === "--topic-id") opts.topicId = next.trim();
      if (arg === "--region") opts.region = next.trim();
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function buildMergedModifyPayload(described) {
  const existingRule = described.Rule ?? {};
  const existingKeyValue = existingRule.KeyValue ?? {};
  const existingKeyValues = Array.isArray(existingKeyValue.KeyValues)
    ? existingKeyValue.KeyValues
    : [];
  const existingKeys = new Set(existingKeyValues.map((item) => item.Key));
  const missingSpecs = UI_CLS_KEY_VALUES.filter((spec) => !existingKeys.has(spec.Key));
  const mergedKeyValues = [...existingKeyValues, ...missingSpecs];

  const keyValueRule = {
    CaseSensitive: Boolean(existingKeyValue.CaseSensitive),
    KeyValues: mergedKeyValues,
  };
  if (typeof existingKeyValue.TemplateType === "string" && existingKeyValue.TemplateType.length > 0) {
    keyValueRule.TemplateType = existingKeyValue.TemplateType;
  }

  const rule = {
    ...(existingRule.FullText ? { FullText: existingRule.FullText } : {}),
    KeyValue: keyValueRule,
    ...(existingRule.Tag ? { Tag: existingRule.Tag } : {}),
    ...(existingRule.DynamicIndex ? { DynamicIndex: existingRule.DynamicIndex } : {}),
  };

  const payload = {
    TopicId: described.TopicId,
    Status: true,
    Rule: rule,
  };
  if (typeof described.IncludeInternalFields === "boolean") {
    payload.IncludeInternalFields = described.IncludeInternalFields;
  }
  if (typeof described.MetadataFlag === "number") {
    payload.MetadataFlag = described.MetadataFlag;
  }
  if (typeof described.CoverageField === "string" && described.CoverageField.length > 0) {
    payload.CoverageField = described.CoverageField;
  }

  return {
    existingCount: existingKeyValues.length,
    missingKeys: missingSpecs.map((spec) => spec.Key),
    totalCount: mergedKeyValues.length,
    payload,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const __filename = fileURLToPath(import.meta.url);
  const repoRoot = path.resolve(path.dirname(__filename), "..");
  const envPath = path.isAbsolute(opts.envFile)
    ? opts.envFile
    : path.resolve(repoRoot, opts.envFile);
  const envMap = parseEnvFile(envPath);

  const topicId = opts.topicId || envMap.CLS_TOPIC_ID || process.env.CLS_TOPIC_ID?.trim() || "";
  const region = opts.region || envMap.CLS_REGION || process.env.CLS_REGION?.trim() || "ap-shanghai";
  if (!topicId || topicId.startsWith("ssm:")) {
    throw new Error(
      `CLS_TOPIC_ID is missing or unmaterialized (${topicId || "empty"}). Materialize ${opts.envFile} or pass --topic-id.`,
    );
  }

  const credentials = resolveCredentials(repoRoot);
  console.log(`Target CLS topic=${topicId} region=${region} credSource=${credentials.source}`);

  const described = await callClsApi({
    action: "DescribeIndex",
    region,
    credentials,
    payload: { TopicId: topicId },
  });

  const plan = buildMergedModifyPayload(described);
  console.log(
    `Existing KeyValues=${plan.existingCount}, Missing UI keys=${plan.missingKeys.length}, Target total=${plan.totalCount}`,
  );
  if (plan.missingKeys.length > 0) {
    console.log(`Missing keys: ${plan.missingKeys.join(", ")}`);
  }

  if (plan.missingKeys.length === 0) {
    console.log("CLS index is already up to date; no ModifyIndex needed.");
    return;
  }

  if (opts.dryRun) {
    console.log("[dry-run] Skipping ModifyIndex.");
    return;
  }

  const modified = await callClsApi({
    action: "ModifyIndex",
    region,
    credentials,
    payload: plan.payload,
  });
  console.log(`ModifyIndex succeeded (RequestId=${modified.RequestId ?? "unknown"}).`);

  const verified = await callClsApi({
    action: "DescribeIndex",
    region,
    credentials,
    payload: { TopicId: topicId },
  });
  const verifiedKeys = new Set((verified.Rule?.KeyValue?.KeyValues ?? []).map((item) => item.Key));
  const stillMissing = UI_CLS_KEY_VALUES.map((s) => s.Key).filter((k) => !verifiedKeys.has(k));
  if (stillMissing.length > 0) {
    throw new Error(`Post-modify DescribeIndex still missing keys: ${stillMissing.join(", ")}`);
  }
  console.log(`Verified CLS index now has ${verifiedKeys.size} KeyValue fields.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

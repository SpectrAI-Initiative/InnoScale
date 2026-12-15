#!/usr/bin/env node
/* global console, Buffer, URL */
/**
 * Local, read-only CLS dashboard for frontend UI telemetry (Daily topic only).
 *
 *   node scripts/cls-dashboard.mjs [--port 8790] [--env-file .env.docker.local] [--topic-id <uuid>] [--region <r>]
 *
 * The browser only talks to 127.0.0.1; this process signs Tencent Cloud API calls server-side,
 * so the AK/SK never reaches the page. Only SearchLog / DescribeTopics are ever called.
 * Credentials: see scripts/lib/tencent-cloud-api.mjs (resolveCredentials).
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { callClsApi, parseEnvFile, resolveCredentials } from "./lib/tencent-cloud-api.mjs";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_QUERY_CHARS = 4000;
const MAX_RANGE_MS = 31 * 24 * 3600 * 1000;
const MAX_EVENTS = 10_000;
const PAGE_LIMIT = 1000;

function printHelp() {
  console.log(
    [
      "Usage: node scripts/cls-dashboard.mjs [options]",
      "",
      "Options:",
      "  --port <n>          Listen port on 127.0.0.1 (default: 8790)",
      "  --env-file <path>   Env file with CLS_TOPIC_ID / CLS_REGION / TELEMETRY_ENV (default: .env.docker.local)",
      "  --topic-id <uuid>   Explicit CLS topic (skips the TELEMETRY_ENV=daily guard)",
      "  --region <region>   Override CLS_REGION (default from env file or ap-shanghai)",
      "  -h, --help          Show this help message",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const opts = { port: 8790, envFile: ".env.docker.local", topicId: "", region: "", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (["--port", "--env-file", "--topic-id", "--region"].includes(arg)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error(`Missing value for ${arg}`);
      if (arg === "--port") {
        const port = Number(next);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid --port ${next}`);
        opts.port = port;
      }
      if (arg === "--env-file") opts.envFile = next;
      if (arg === "--topic-id") opts.topicId = next.trim();
      if (arg === "--region") opts.region = next.trim();
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "body_too_large", "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, "invalid_json", "Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function validateRange(body) {
  const query = typeof body.query === "string" ? body.query.trim() : "";
  const from = Number(body.from);
  const to = Number(body.to);
  if (!query) throw new HttpError(400, "invalid_query", "query is required");
  if (query.length > MAX_QUERY_CHARS) throw new HttpError(400, "query_too_long", `query exceeds ${MAX_QUERY_CHARS} chars`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new HttpError(400, "invalid_range", "from/to must be epoch ms with from < to");
  }
  if (to - from > MAX_RANGE_MS) throw new HttpError(400, "range_too_large", "time range must be <= 31 days");
  return { query, from: Math.trunc(from), to: Math.trunc(to) };
}

function parseLogJson(raw) {
  let log;
  try {
    log = JSON.parse(raw);
  } catch {
    return { _raw: String(raw).slice(0, 2000) };
  }
  if (typeof log.payload_json === "string") {
    try {
      log.payload = JSON.parse(log.payload_json);
    } catch {
      /* keep payload_json as-is */
    }
  }
  delete log.__TAG__;
  return log;
}

function sqlRows(response) {
  if (Array.isArray(response.AnalysisRecords) && response.AnalysisRecords.length > 0) {
    return response.AnalysisRecords.map((r) => {
      try {
        return JSON.parse(r);
      } catch {
        return { value: r };
      }
    });
  }
  return (response.AnalysisResults ?? []).map((entry) =>
    Object.fromEntries((entry.Data ?? []).map((d) => [d.Key, d.Value])),
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const __filename = fileURLToPath(import.meta.url);
  const scriptDir = path.dirname(__filename);
  const repoRoot = path.resolve(scriptDir, "..");
  const htmlPath = path.join(scriptDir, "cls-dashboard", "index.html");
  const envPath = path.isAbsolute(opts.envFile) ? opts.envFile : path.resolve(repoRoot, opts.envFile);
  const envMap = parseEnvFile(envPath);

  let topicId = opts.topicId;
  if (!topicId) {
    if (envMap.TELEMETRY_ENV !== "daily") {
      throw new Error(
        `Refusing to start: ${opts.envFile} has TELEMETRY_ENV=${envMap.TELEMETRY_ENV || "(unset)"}; this dashboard defaults to the Daily topic only. Pass --topic-id explicitly to override.`,
      );
    }
    topicId = envMap.CLS_TOPIC_ID || "";
  }
  if (!topicId || topicId.startsWith("ssm:")) {
    throw new Error(`CLS_TOPIC_ID is missing or unmaterialized in ${opts.envFile}; materialize it or pass --topic-id.`);
  }
  const region = opts.region || envMap.CLS_REGION || "ap-shanghai";
  const envLabel = opts.topicId ? "custom" : "daily";
  const credentials = resolveCredentials(repoRoot);

  let metaCache = null;
  async function getMeta() {
    if (metaCache) return metaCache;
    let topicName = "";
    let logsetName = "";
    try {
      const res = await callClsApi({
        action: "DescribeTopics",
        region,
        credentials,
        payload: { Filters: [{ Key: "topicId", Values: [topicId] }] },
      });
      const topic = res.Topics?.[0];
      topicName = topic?.TopicName ?? "";
      logsetName = topic?.LogsetInfo?.LogsetName ?? "";
    } catch (err) {
      console.warn(`[cls-dashboard] DescribeTopics failed: ${err.message}`);
    }
    metaCache = { topicId, region, env: envLabel, topicName, logsetName, credSource: credentials.source };
    return metaCache;
  }

  async function searchOnce({ query, from, to, limit, context, sort }) {
    return callClsApi({
      action: "SearchLog",
      region,
      credentials,
      payload: {
        TopicId: topicId,
        From: from,
        To: to,
        Query: query,
        Limit: limit,
        Sort: sort,
        SyntaxRule: 1,
        ...(context ? { Context: context } : {}),
      },
    });
  }

  async function handleSql(body) {
    const { query, from, to } = validateRange(body);
    if (!query.includes("|")) throw new HttpError(400, "not_sql", "SQL endpoint expects `<filter> | select ...`");
    const res = await searchOnce({ query, from, to, limit: 100, sort: "desc" });
    return { analysis: Boolean(res.Analysis), colNames: res.ColNames ?? [], rows: sqlRows(res) };
  }

  async function handleEvents(body) {
    const { query, from, to } = validateRange(body);
    if (query.includes("|")) throw new HttpError(400, "sql_not_allowed", "events endpoint expects a filter query without SQL");
    const sort = body.sort === "asc" ? "asc" : "desc";
    const max = Math.min(Math.max(Number(body.max) || MAX_EVENTS, 1), MAX_EVENTS);
    const events = [];
    let context = "";
    let listOver = false;
    let pages = 0;
    while (events.length < max) {
      const res = await searchOnce({
        query,
        from,
        to,
        limit: Math.min(PAGE_LIMIT, max - events.length),
        context,
        sort,
      });
      pages += 1;
      for (const item of res.Results ?? []) {
        const log = parseLogJson(item.LogJson);
        log.__time = item.Time;
        events.push(log);
      }
      listOver = Boolean(res.ListOver);
      context = res.Context || "";
      if (listOver || !context || (res.Results ?? []).length === 0) break;
    }
    return { events, truncated: !listOver && events.length >= max, pages };
  }

  const allowedHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`]);

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    try {
      if (!allowedHosts.has(String(req.headers.host ?? "").toLowerCase())) {
        throw new HttpError(403, "forbidden_host", "Forbidden host");
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = fs.readFileSync(htmlPath);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(html);
        return;
      }
      if (req.method === "GET" && url.pathname === "/favicon.ico") {
        res.writeHead(204, { "Cache-Control": "max-age=86400" });
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/meta") {
        sendJson(res, 200, await getMeta());
        return;
      }
      if (req.method === "POST" && (url.pathname === "/api/sql" || url.pathname === "/api/events")) {
        if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
          throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        const result = url.pathname === "/api/sql" ? await handleSql(body) : await handleEvents(body);
        const count = result.rows ? `rows=${result.rows.length}` : `events=${result.events.length}${result.truncated ? " (truncated)" : ""}`;
        console.log(`[cls-dashboard] ${url.pathname} ${Date.now() - started}ms ${count} q=${String(body.query).slice(0, 80)}`);
        sendJson(res, 200, result);
        return;
      }
      throw new HttpError(404, "not_found", "Not found");
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      console.warn(`[cls-dashboard] upstream error: ${err.message}`);
      sendJson(res, 502, { error: err.message, code: err.code || "cls_error" });
    }
  });

  server.listen(opts.port, "127.0.0.1", () => {
    console.log(
      `CLS dashboard: http://127.0.0.1:${opts.port}  topic=${topicId} region=${region} env=${envLabel} credSource=${credentials.source}`,
    );
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

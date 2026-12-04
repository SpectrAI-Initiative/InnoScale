#!/usr/bin/env node
/**
 * AGS cold-start measurement (Tencent Cloud Agent Sandbox).
 *
 * No dependencies: Node >= 20 (global fetch, crypto).
 *
 * Read-only first:
 *   node scripts/ags-cold-start.mjs --dry-run
 *   node scripts/ags-cold-start.mjs --quota --tools --instances
 *
 * Measure:
 *   node scripts/ags-cold-start.mjs --create-tool --run --rounds 10
 *   node scripts/ags-cold-start.mjs --tool-name innoscale-coldstart-code \
 *     --image ccr.ccs.tencentyun.com/ags-image/sandbox-code:latest --run
 *
 * Add a COS mount (T2):
 *   ... --mount-bucket <bucket> --mount-path sandbox-coldstart/
 *
 * Cleanup:
 *   node scripts/ags-cold-start.mjs --cleanup
 *   node scripts/ags-cold-start.mjs --delete-tool --tool-name innoscale-coldstart-code
 *
 * Credentials: TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY, else
 * %USERPROFILE%\Desktop\SecretKey.csv (header SecretId,SecretKey).
 * Secrets are never printed.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const AGS_HOST = "ags.tencentcloudapi.com";
const AGS_VERSION = "2025-09-20";
const DEFAULT_REGION = "ap-shanghai";
const DEFAULT_DOMAIN = "ap-shanghai.tencentags.com";
const TEST_METADATA_KEY = "innoscale-coldstart";

function usage() {
  console.log(`AGS cold-start measurement

  --dry-run                 print requests, no network, no credentials needed
  --quota                   DescribeQuotaOverview
  --tools                   DescribeSandboxToolList (raw JSON)
  --instances               DescribeSandboxInstanceList (raw JSON)
  --create-tool             create the test tool (needs --tool-name)
  --delete-tool             delete the test tool
  --cleanup                 stop every test instance (metadata ${TEST_METADATA_KEY})
  --run                     run the measurement rounds
  --pause-resume            measure pause -> resume instead of cold start
  --snapshot-test           build a snapshot, start from it, measure (Beta)
  --rounds <n>              default 10
  --tool-name <name>        default innoscale-coldstart-code
  --tool-id <id>            delete by tool id instead of name
  --tool-type <type>        custom | code-interpreter (default custom)
  --image <ref>             default ccr.ccs.tencentyun.com/ags-image/sandbox-code:latest
  --registry-type <type>    personal | enterprise (default personal)
  --role-arn <arn>          CAM role for CCR/TCR pulls
  --command <cmd>           custom image command (default /usr/bin/envd)
  --cam-roles               DescribeRoleList (CAM, read-only)
  --ensure-role             create/attach the AGS image-pull role (CAM write)
  --delete-role             detach policies and delete the test role
  --role-name <name>        default innoscale-ags-coldstart
  --port <n>                runtime port (default 4096; official code image uses 49983)
  --health-path <path>      default /
  --timeout <5m|10m|...>    instance timeout (default 10m)
  --mount-bucket <bucket>   COS bucket for a workspace mount
  --mount-path <path>       COS prefix (default sandbox-coldstart/)
  --mount-endpoint <host>   optional COS endpoint
  --output <dir>            default ./ags-cold-start-<timestamp>
  --keep                    do not stop instances after a failed round
  --concurrency <list>      reserved for later, e.g. 1,3,6
`);
}

function parseArgs(argv) {
  const a = {
    rounds: 10,
    toolName: "innoscale-coldstart-code",
    toolType: "custom",
    image: "ccr.ccs.tencentyun.com/ags-image/sandbox-code:latest",
    registryType: "personal",
    port: 4096,
    healthPath: "/",
    args: [],
    env: {},
    probePath: "/health",
    privileged: false,
    probeFailureThreshold: 3,
    timeout: "10m",
    region: DEFAULT_REGION,
    domain: DEFAULT_DOMAIN,
    mountPath: "sandbox-coldstart/",
    output: null,
    keep: false,
    concurrency: [1],
    command: ["/usr/bin/envd"],
    roleName: "innoscale-ags-coldstart",
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${k} needs a value`);
      return v;
    };
    switch (k) {
      case "--dry-run": a.dryRun = true; break;
      case "--quota": a.quota = true; break;
      case "--tools": a.tools = true; break;
      case "--instances": a.instances = true; break;
      case "--create-tool": a.createTool = true; break;
      case "--delete-tool": a.deleteTool = true; break;
      case "--cleanup": a.cleanup = true; break;
      case "--run": a.run = true; break;
      case "--pause-resume": a.pauseResume = true; break;
      case "--snapshot-test": a.snapshotTest = true; break;
      case "--rounds": a.rounds = Number(next()); break;
      case "--tool-name": a.toolName = next(); break;
      case "--tool-id": a.toolId = next(); break;
      case "--tool-type": a.toolType = next(); break;
      case "--image": a.image = next(); break;
      case "--registry-type": a.registryType = next(); break;
      case "--role-arn": a.roleArn = next(); break;
      case "--command": a.command = next().split(/\s+/); break;
      case "--arg": a.args.push(next()); break;
      case "--env": { const kv = next(); const i = kv.indexOf("="); if (i < 1) throw new Error("--env needs KEY=VALUE"); a.env[kv.slice(0,i)] = kv.slice(i+1); break; }
      case "--probe-port": a.probePort = Number(next()); break;
      case "--probe-path": a.probePath = next(); break;
      case "--probe-failure": a.probeFailureThreshold = Number(next()); break;
      case "--privileged": a.privileged = true; break;
      case "--cam-roles": a.camRoles = true; break;
      case "--ensure-role": a.ensureRole = true; break;
      case "--delete-role": a.deleteRole = true; break;
      case "--ssm-cos-bucket": a.ssmCosBucket = true; break;
      case "--tcr-repos": a.tcrRepos = true; break;
      case "--tcr-instances": a.tcrInstances = true; break;
      case "--tcr-tags": a.tcrTags = next(); break;
      case "--cos-ensure-prefix": a.cosEnsurePrefix = true; break;
      case "--secret-name": a.secretName = next(); break;
      case "--secret-version": a.secretVersion = next(); break;
      case "--role-name": a.roleName = next(); break;
      case "--port": a.port = Number(next()); break;
      case "--health-path": a.healthPath = next(); break;
      case "--timeout": a.timeout = next(); break;
      case "--mount-bucket": a.mountBucket = next(); break;
      case "--mount-path": a.mountPath = next(); break;
      case "--mount-endpoint": a.mountEndpoint = next(); break;
      case "--mount-readonly": a.mountReadOnly = true; break;
      case "--mount-subpath": a.mountSubPath = true; break;
      case "--output": a.output = next(); break;
      case "--keep": a.keep = true; break;
      case "--concurrency":
        a.concurrency = next().split(",").map((s) => Number(s.trim())).filter(Boolean);
        break;
      case "--help":
      case "-h": usage(); process.exit(0); break;
      default: throw new Error(`unknown option ${k}`);
    }
  }
  if (!Number.isInteger(a.rounds) || a.rounds < 1) throw new Error("--rounds must be a positive integer");
  if (!a.output) a.output = path.join(process.cwd(), `ags-cold-start-${timestampSlug()}`);
  return a;
}

function timestampSlug() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
}

function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function loadCredentials() {
  const envId = process.env.TENCENTCLOUD_SECRET_ID?.trim();
  const envKey = process.env.TENCENTCLOUD_SECRET_KEY?.trim();
  if (envId && envKey) return { secretId: envId, secretKey: envKey, source: "env" };

  const file = path.join(os.homedir(), "Desktop", "SecretKey.csv");
  if (!fs.existsSync(file)) {
    throw new Error(
      `No credentials. Set TENCENTCLOUD_SECRET_ID/TENCENTCLOUD_SECRET_KEY or put SecretKey.csv on the Desktop (${file}).`,
    );
  }
  const lines = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new Error(`${file} is empty`);
  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  let idIdx = header.indexOf("secretid");
  let keyIdx = header.indexOf("secretkey");
  let row;
  if (idIdx >= 0 && keyIdx >= 0) {
    if (!lines[1]) throw new Error(`${file} has a header but no data row`);
    row = parseCsvLine(lines[1]);
  } else {
    idIdx = 0;
    keyIdx = 1;
    row = parseCsvLine(lines[0]);
  }
  const secretId = row[idIdx]?.trim();
  const secretKey = row[keyIdx]?.trim();
  if (!secretId || !secretKey) throw new Error(`${file} does not contain SecretId,SecretKey`);
  return { secretId, secretKey, source: file };
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function tc3Authorization({ secretId, secretKey }, { service, host, payload, timestamp }) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalRequest = [
    "POST", "/", "",
    `content-type:application/json; charset=utf-8\nhost:${host}\n`,
    "content-type;host",
    sha256Hex(payload),
  ].join("\n");
  const scope = `${date}/${service}/tc3_request`;
  const stringToSign = ["TC3-HMAC-SHA256", String(timestamp), scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(`TC3${secretKey}`, date), service), "tc3_request");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`;
}

class AgsError extends Error {
  constructor(action, code, message, requestId) {
    super(`${action} failed: ${code}: ${message}${requestId ? ` (RequestId ${requestId})` : ""}`);
    this.action = action;
    this.code = code;
    this.requestId = requestId;
  }
}

class AgsApi {
  constructor({ credentials, region = DEFAULT_REGION, host = AGS_HOST, service = "ags", version = AGS_VERSION }) {
    this.credentials = credentials;
    this.region = region;
    this.host = host;
    this.service = service;
    this.version = version;
  }

  async call(action, params = {}, { timeoutMs = 30_000, retries = 2, idempotent = true } = {}) {
    const payload = JSON.stringify(params);
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const timestamp = Math.floor(Date.now() / 1000);
      let response;
      try {
        response = await fetch(`https://${this.host}`, {
          method: "POST",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Authorization: tc3Authorization(this.credentials, {
              service: this.service, host: this.host, payload, timestamp,
            }),
            "Content-Type": "application/json; charset=utf-8",
            Host: this.host,
            "X-TC-Action": action,
            "X-TC-Timestamp": String(timestamp),
            "X-TC-Version": this.version,
            "X-TC-Region": this.region,
          },
          body: payload,
        });
      } catch (error) {
        lastError = new AgsError(action, "NETWORK", error.message);
        if (attempt < retries) { await sleep(500 * (attempt + 1)); continue; }
        throw lastError;
      }

      let body;
      try {
        body = await response.json();
      } catch {
        lastError = new AgsError(action, `HTTP${response.status}`, "non-JSON response");
        if (attempt < retries && response.status >= 500) { await sleep(1000 * (attempt + 1)); continue; }
        throw lastError;
      }
      const result = body?.Response;
      if (!result) throw new AgsError(action, `HTTP${response.status}`, "empty response");
      if (result.Error) {
        const err = new AgsError(action, result.Error.Code, result.Error.Message, result.RequestId);
        const retryable =
          /RequestLimitExceeded|InternalError|RequestInProgress|DependencyUnavailable|ResourceUnavailable/i.test(result.Error.Code) ||
          response.status === 429 || response.status >= 500;
        if (retryable && attempt < retries && (idempotent || action !== "StartSandboxInstance")) {
          lastError = err;
          await sleep(1000 * (attempt + 1));
          continue;
        }
        throw err;
      }
      return result;
    }
    throw lastError;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function nowIso() {
  return new Date().toISOString();
}

function log(...parts) {
  console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...parts);
}

function toolSpec(a) {
  const custom = {
    Image: a.image,
    ImageRegistryType: a.registryType,
    Command: a.command,
    Args: a.args,
    Ports: [
      { Name: "runtime", Port: a.port, Protocol: "TCP" },
      ...(a.probePort && a.probePort !== a.port ? [{ Name: "probe", Port: a.probePort, Protocol: "TCP" }] : []),
    ],
    ...(Object.keys(a.env).length ? { Env: Object.entries(a.env).map(([Name, Value]) => ({ Name, Value })) } : {}),
    Resources: { CPU: "4", Memory: "8Gi", Storage: "10Gi" },
    Probe: {
      HttpGet: { Path: a.probePath, Port: a.probePort ?? a.port, Scheme: "HTTP" },
      ReadyTimeoutMs: 30_000,
      ProbePeriodMs: 3_000,
      ProbeTimeoutMs: 1_000,
      FailureThreshold: a.probeFailureThreshold,
      SuccessThreshold: 1,
    },
    SecurityContext: { Privileged: a.privileged },
  };
  const spec = {
    ToolName: a.toolName,
    ToolType: a.toolType,
    Description: "InnoScale AGS cold-start measurement",
    DefaultTimeout: a.timeout,
    NetworkConfiguration: { NetworkMode: "PUBLIC" },
    ClientToken: `${a.toolName}-${Date.now()}`,
    ...(a.roleArn ? { RoleArn: a.roleArn } : {}),
    ...(a.toolType === "custom" ? { CustomConfiguration: custom } : {}),
  };
  if (a.mountBucket) {
    spec.StorageMounts = [{
      Name: "workspace",
      MountPath: "/workspace",
      ReadOnly: Boolean(a.mountReadOnly),
      StorageSource: {
        Cos: {
          BucketName: a.mountBucket,
          BucketPath: a.mountPath,
          ...(a.mountEndpoint ? { Endpoint: a.mountEndpoint } : {}),
        },
      },
    }];
  }
  return spec;
}

function startParams(a, { clientToken, runId, withMount = true }) {
  const params = {
    ToolName: a.toolName,
    Timeout: a.timeout,
    ClientToken: clientToken,
    AuthMode: "TOKEN",
    Metadata: [
      { Name: TEST_METADATA_KEY, Value: "1" },
      { Name: "innoscale-run-id", Value: runId },
    ],
  };
  if (withMount && a.mountBucket && a.mountSubPath) {
    params.MountOptions = [{ Name: "workspace", SubPath: `${a.mountPath.replace(/\/+$/, "")}/${runId}` }];
  }
  return params;
}

function endpointFor(a, instanceId, port = a.port) {
  return `https://${port}-${instanceId}.${a.domain}${a.healthPath.startsWith("/") ? a.healthPath : `/${a.healthPath}`}`;
}

async function probe(url, token, { timeoutMs = 3000, acceptBelow = 500 } = {}) {
  try {
    const headers = token ? { "X-Access-Token": token } : {};
    const res = await fetch(url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
    return { ok: res.status < acceptBelow, status: res.status };
  } catch (error) {
    return { ok: false, status: 0, error: error.message };
  }
}

function statusOf(instance) {
  return instance?.Status ?? null;
}

const TERMINAL_BAD = new Set(["FAILED", "STOPPED", "STOP_FAILED", "ERROR"]);

async function waitRunning(api, instanceId, { timeoutMs = 120_000, intervalMs = 500 } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const page = await api.call("DescribeSandboxInstanceList", { InstanceIds: [instanceId] });
    const instance = page.InstanceSet?.[0] ?? null;
    last = statusOf(instance);
    if (last === "RUNNING") return { instance, waitedMs: Date.now() - started };
    if (last === null || TERMINAL_BAD.has(last)) {
      throw new Error(`instance ${instanceId} is ${last ?? "gone"}`);
    }
    await sleep(intervalMs);
  }
  throw new Error(`instance ${instanceId} did not reach RUNNING within ${timeoutMs}ms (last ${last})`);
}

async function waitStopped(api, instanceId, { timeoutMs = 90_000, intervalMs = 500 } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const page = await api.call("DescribeSandboxInstanceList", { InstanceIds: [instanceId] });
    const instance = page.InstanceSet?.[0] ?? null;
    last = statusOf(instance);
    if (last === null || last === "STOPPED" || last === "STOPPING") {
      if (last === "STOPPED" || last === null) return Date.now() - started;
    }
    await sleep(intervalMs);
  }
  throw new Error(`instance ${instanceId} did not stop within ${timeoutMs}ms (last ${last})`);
}

async function waitStatus(api, instanceId, wanted, { timeoutMs = 120_000, intervalMs = 500 } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const page = await api.call("DescribeSandboxInstanceList", { InstanceIds: [instanceId] });
    const instance = page.InstanceSet?.[0] ?? null;
    last = statusOf(instance);
    if (last === wanted) return { instance, waitedMs: Date.now() - started };
    if (last === null || TERMINAL_BAD.has(last)) {
      throw new Error(`instance ${instanceId} is ${last ?? "gone"}, wanted ${wanted}`);
    }
    await sleep(intervalMs);
  }
  throw new Error(`instance ${instanceId} did not reach ${wanted} within ${timeoutMs}ms (last ${last})`);
}

async function acquireToken(api, instanceId, port = 0) {  const result = await api.call("AcquireSandboxInstanceToken", { InstanceId: instanceId });
  // Token covers envd (49983); TrafficToken covers every other port.
  const token = port === 49983 ? result.Token : (result.TrafficToken || result.Token);
  if (!token) throw new Error("AcquireSandboxInstanceToken returned no token");
  return { token, expiresAt: result.ExpiresAt ?? null, rawKeys: Object.keys(result) };
}

async function waitHealthy(api, a, instanceId, { timeoutMs = 120_000, intervalMs = 500, token } = {}) {
  const started = Date.now();
  let current = token ? { token } : await acquireToken(api, instanceId, a.port);
  let lastStatus = 0;
  while (Date.now() - started < timeoutMs) {
    const url = endpointFor(a, instanceId);
    const result = await probe(url, current.token);
    lastStatus = result.status;
    if (result.ok) return { waitedMs: Date.now() - started, status: result.status, url };
    if (result.status === 401 || result.status === 403) {
      current = await acquireToken(api, instanceId, a.port);
    }
    await sleep(intervalMs);
  }
  throw new Error(`instance ${instanceId} did not answer <500 within ${timeoutMs}ms (last HTTP ${lastStatus}, url ${endpointFor(a, instanceId)})`);
}

async function listAllTestInstances(api) {
  const out = [];
  let nextToken;
  do {
    const page = await api.call("DescribeSandboxInstanceList", {
      MaxResults: 100,
      ...(nextToken ? { NextToken: nextToken } : {}),
    });
    for (const instance of page.InstanceSet ?? []) {
      const isTest = (instance.Metadata ?? []).some((m) => m.Name === TEST_METADATA_KEY);
      if (isTest) out.push(instance);
    }
    nextToken = page.NextToken || undefined;
  } while (nextToken);
  return out;
}

function stats(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return { n: 0 };
  const q = (p) => xs[Math.min(xs.length - 1, Math.max(0, Math.ceil(p * xs.length) - 1))];
  const sum = xs.reduce((a, b) => a + b, 0);
  return {
    n: xs.length,
    mean: Math.round(sum / xs.length),
    min: xs[0],
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    max: xs[xs.length - 1],
  };
}

function printStats(label, records, key) {
  const s = stats(records.filter((r) => !r.error).map((r) => r[key]));
  if (!s.n) { console.log(`${label}: no successful samples`); return s; }
  console.log(
    `${label}: n=${s.n} mean=${s.mean}ms p50=${s.p50}ms p95=${s.p95}ms p99=${s.p99}ms min=${s.min}ms max=${s.max}ms`,
  );
  return s;
}

function writeResults(a, runId, records, meta, prefix = "samples") {
  fs.mkdirSync(a.output, { recursive: true });
  const jsonl = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  fs.writeFileSync(path.join(a.output, `${prefix}.jsonl`), jsonl, "utf8");
  const csvHeader = "round,instanceId,startMs,runningMs,tokenMs,healthyMs,totalMs,status,error\n";
  const csv = records.map((r) =>
    [r.round, r.instanceId ?? "", r.startMs ?? "", r.runningMs ?? "", r.tokenMs ?? "", r.healthyMs ?? "", r.totalMs ?? "", r.status ?? "", (r.error ?? "").replace(/"/g, '""')]
      .map((v, i) => (i === 8 ? `"${v}"` : v)).join(","),
  ).join("\n") + "\n";
  fs.writeFileSync(path.join(a.output, `${prefix}.csv`), csvHeader + csv, "utf8");
  fs.writeFileSync(path.join(a.output, "meta.json"), JSON.stringify({ runId, ...meta }, null, 2), "utf8");
  console.log(`raw: ${a.output}`);
}

async function runRounds(api, a, { rounds, withMount }) {
  const runId = `run-${timestampSlug()}-${crypto.randomBytes(3).toString("hex")}`;
  const records = [];
  for (let i = 1; i <= rounds; i++) {
    const record = { round: i, runId, startedAt: nowIso() };
    const clientToken = `${a.toolName}-${runId}-${i}`.slice(0, 64);
    const params = startParams(a, { clientToken, runId, withMount });
    try {
      log(`round ${i}/${rounds}: StartSandboxInstance`);
      const t0 = Date.now();
      const started = await api.call("StartSandboxInstance", params, { timeoutMs: 180_000, retries: 0 });
      const instanceId = started.Instance?.InstanceId;
      if (!instanceId) throw new Error("StartSandboxInstance returned no InstanceId");
      record.instanceId = instanceId;
      record.startMs = Date.now() - t0;
      record.startStatus = started.Instance?.Status ?? null;
      record.imageDigest = started.Instance?.CustomConfiguration?.ImageDigest ?? null;

      const running = await waitRunning(api, instanceId);
      record.runningMs = Date.now() - t0;
      record.runningStatus = statusOf(running.instance);

      const token = await acquireToken(api, instanceId, a.port);
      record.tokenMs = Date.now() - t0;

      const healthy = await waitHealthy(api, a, instanceId, { token: token.token });
      record.healthyMs = Date.now() - t0;
      record.healthStatus = healthy.status;
      record.totalMs = Date.now() - t0;
      record.status = "ok";
      log(`round ${i}: total=${record.totalMs}ms start=${record.startMs}ms token=${record.tokenMs}ms health=${record.healthyMs}ms`);
    } catch (error) {
      record.error = error.message;
      record.status = "error";
      record.totalMs = record.totalMs ?? null;
      log(`round ${i}: FAILED ${error.message}`);
    } finally {
      if (record.instanceId) {
        try {
          const tStop = Date.now();
          await api.call("StopSandboxInstance", { InstanceId: record.instanceId }, { retries: 1 });
          record.stopMs = await waitStopped(api, record.instanceId);
          log(`round ${i}: stopped in ${record.stopMs}ms (request ${Date.now() - tStop}ms)`);
        } catch (error) {
          record.stopError = error.message;
          log(`round ${i}: stop failed: ${error.message}`);
          if (!a.keep) {
            log(`round ${i}: keeping instance ${record.instanceId} for manual cleanup`);
          }
        }
      }
      records.push(record);
    }
    await sleep(1000);
  }
  return { runId, records };
}

async function pauseResumeRounds(api, a, { rounds }) {
  const runId = `pause-${timestampSlug()}-${crypto.randomBytes(3).toString("hex")}`;
  const records = [];
  for (let i = 1; i <= rounds; i++) {
    const record = { round: i, runId, startedAt: nowIso() };
    try {
      const params = startParams(a, {
        clientToken: `${a.toolName}-${runId}-${i}`.slice(0, 64),
        runId,
        withMount: Boolean(a.mountBucket),
      });
      const t0 = Date.now();
      const started = await api.call("StartSandboxInstance", params, { timeoutMs: 180_000, retries: 0 });
      const instanceId = started.Instance?.InstanceId;
      if (!instanceId) throw new Error("StartSandboxInstance returned no InstanceId");
      record.instanceId = instanceId;
      await waitRunning(api, instanceId);
      let token = await acquireToken(api, instanceId, a.port);
      await waitHealthy(api, a, instanceId, { token: token.token });
      record.coldMs = Date.now() - t0;
      log(`pause/resume ${i}/${rounds}: cold=${record.coldMs}ms, pausing`);

      const tPause = Date.now();
      await api.call("PauseSandboxInstance", { InstanceId: instanceId, Memory: false }, { retries: 0 });
      await waitStatus(api, instanceId, "PAUSED", { timeoutMs: 120_000 });
      record.pauseMs = Date.now() - tPause;

      await sleep(5_000);

      const tResume = Date.now();
      await api.call("ResumeSandboxInstance", { InstanceId: instanceId, Timeout: a.timeout }, { retries: 0 });
      await waitRunning(api, instanceId);
      record.resumeRunningMs = Date.now() - tResume;
      token = await acquireToken(api, instanceId, a.port);
      await waitHealthy(api, a, instanceId, { token: token.token });
      record.resumeHealthyMs = Date.now() - tResume;
      record.status = "ok";
      log(`pause/resume ${i}: pause=${record.pauseMs}ms resumeRunning=${record.resumeRunningMs}ms resumeHealthy=${record.resumeHealthyMs}ms`);
    } catch (error) {
      record.error = error.message;
      record.status = "error";
      log(`pause/resume ${i}: FAILED ${error.message}`);
    } finally {
      if (record.instanceId) {
        try {
          await api.call("StopSandboxInstance", { InstanceId: record.instanceId }, { retries: 1 });
          await waitStopped(api, record.instanceId);
        } catch (error) {
          record.stopError = error.message;
        }
      }
      records.push(record);
    }
    await sleep(1000);
  }
  return { runId, records };
}

function cosAuthorization({ secretId, secretKey, method, key, host }) {
  const now = Math.floor(Date.now() / 1000);
  const signTime = `${now};${now + 600}`;
  const signKey = crypto.createHmac("sha1", secretKey).update(signTime).digest("hex");
  const httpString = `${method.toLowerCase()}\n/${key}\n\nhost=${host}\n`;
  const stringToSign = `sha1\n${signTime}\n${crypto.createHash("sha1").update(httpString).digest("hex")}\n`;
  const signature = crypto.createHmac("sha1", signKey).update(stringToSign).digest("hex");
  return [
    "q-sign-algorithm=sha1",
    `q-ak=${secretId}`,
    `q-sign-time=${signTime}`,
    `q-key-time=${signTime}`,
    "q-header-list=host",
    "q-url-param-list=",
    `q-signature=${signature}`,
  ].join("&");
}

async function snapshotTest(api, a) {
  const runId = `snapshot-${timestampSlug()}-${crypto.randomBytes(3).toString("hex")}`;
  const record = { runId, startedAt: nowIso() };
  const sourceParams = startParams(a, {
    clientToken: `${a.toolName}-${runId}-src`.slice(0, 64),
    runId,
    withMount: Boolean(a.mountBucket),
  });
  let sourceId = null;
  let snapshotId = null;
  try {
    log("snapshot: starting source instance");
    const source = await api.call("StartSandboxInstance", sourceParams, { timeoutMs: 180_000, retries: 0 });
    sourceId = source.Instance?.InstanceId;
    if (!sourceId) throw new Error("source instance has no id");
    await waitRunning(api, sourceId);
    const sourceToken = await acquireToken(api, sourceId, a.port);
    await waitHealthy(api, a, sourceId, { token: sourceToken.token });
    log(`snapshot: source ${sourceId} healthy`);

    log("snapshot: CreateSandboxSnapshot");
    const created = await api.call("CreateSandboxSnapshot", {
      InstanceId: sourceId,
      SnapshotName: `${a.toolName}-${timestampSlug()}`.slice(0, 64),
      Memory: false,
      ClientToken: `${a.toolName}-${runId}-snap`.slice(0, 64),
    }, { timeoutMs: 60_000, retries: 0 });
    snapshotId = created.Snapshot?.SnapshotId;
    if (!snapshotId) throw new Error("CreateSandboxSnapshot returned no SnapshotId");
    record.snapshotId = snapshotId;
    const tSnap = Date.now();
    for (;;) {
      const page = await api.call("DescribeSandboxSnapshotList", { SnapshotIds: [snapshotId] });
      const snap = page.SnapshotSet?.[0];
      const status = snap?.Status;
      if (status === "ACTIVE") break;
      if (["FAILED", "ERROR", "DELETED"].includes(status)) throw new Error(`snapshot ${snapshotId} is ${status}`);
      if (Date.now() - tSnap > 300_000) throw new Error(`snapshot ${snapshotId} not ACTIVE in 300s (last ${status})`);
      await sleep(1000);
    }
    record.snapshotMs = Date.now() - tSnap;

    await api.call("StopSandboxInstance", { InstanceId: sourceId }, { retries: 1 });
    await waitStopped(api, sourceId);
    sourceId = null;

    log("snapshot: starting from snapshot");
    const t0 = Date.now();
    const started = await api.call("StartSandboxInstance", {
      SnapshotId: snapshotId,
      Timeout: a.timeout,
      ClientToken: `${a.toolName}-${runId}-from-snap`.slice(0, 64),
      AuthMode: "TOKEN",
      Metadata: [
        { Name: TEST_METADATA_KEY, Value: "1" },
        { Name: "innoscale-run-id", Value: runId },
      ],
    }, { timeoutMs: 180_000, retries: 0 });
    const instanceId = started.Instance?.InstanceId;
    record.instanceId = instanceId;
    record.startMs = Date.now() - t0;
    await waitRunning(api, instanceId);
    record.runningMs = Date.now() - t0;
    const token = await acquireToken(api, instanceId, a.port);
    record.tokenMs = Date.now() - t0;
    await waitHealthy(api, a, instanceId, { token: token.token });
    record.healthyMs = Date.now() - t0;
    record.totalMs = Date.now() - t0;
    record.status = "ok";
    log(`snapshot: from-snapshot total=${record.totalMs}ms (snapshot build ${record.snapshotMs}ms)`);
  } catch (error) {
    record.error = error.message;
    record.status = "error";
    log(`snapshot: FAILED ${error.message}`);
  } finally {
    if (record.instanceId) {
      try {
        await api.call("StopSandboxInstance", { InstanceId: record.instanceId }, { retries: 1 });
        await waitStopped(api, record.instanceId);
      } catch (error) { record.stopError = error.message; }
    }
    if (sourceId) {
      try {
        await api.call("StopSandboxInstance", { InstanceId: sourceId }, { retries: 1 });
        await waitStopped(api, sourceId);
      } catch (error) { record.stopError = error.message; }
    }
    if (snapshotId) {
      try {
        await api.call("DeleteSandboxSnapshot", { SnapshotId: snapshotId }, { retries: 0 });
      } catch (error) { record.deleteSnapshotError = error.message; }
    }
  }
  return record;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));

  if (a.dryRun) {
    console.log("=== CreateSandboxTool ===");
    console.log(JSON.stringify(toolSpec(a), null, 2));
    console.log("\n=== StartSandboxInstance (round 1) ===");
    console.log(JSON.stringify(startParams(a, { clientToken: `${a.toolName}-dry-run-1`, runId: "run-dry-run", withMount: true }), null, 2));
    console.log(`\n=== Measurement ===\nrounds=${a.rounds} port=${a.port} health=${a.healthPath} timeout=${a.timeout} domain=${a.domain}`);
    console.log("No credentials read, no network call made.");
    return;
  }

  const credentials = loadCredentials();
  console.log(`credentials: ${credentials.source}`);
  const api = new AgsApi({ credentials, region: a.region });

  if (a.camRoles) {
    const cam = new AgsApi({ credentials, region: "ap-shanghai", host: "cam.tencentcloudapi.com", service: "cam", version: "2019-01-16" });
    const r = await cam.call("DescribeRoleList", { Page: 1, Rp: 100 });
    console.log("=== DescribeRoleList ===");
    console.log(JSON.stringify(r, null, 2));
  }

  if (a.tcrInstances) {
    const tcr = new AgsApi({ credentials, region: "ap-shanghai", host: "tcr.tencentcloudapi.com", service: "tcr", version: "2019-09-24" });
    const r = await tcr.call("DescribeInstances", {});
    console.log(JSON.stringify(r, null, 2));
  }

  if (a.tcrRepos || a.tcrTags) {
    const tcr = new AgsApi({ credentials, region: "ap-shanghai", host: "tcr.tencentcloudapi.com", service: "tcr", version: "2019-09-24" });
    if (a.tcrTags) {
      const r = await tcr.call("DescribeImagePersonal", { RepoName: a.tcrTags });
      console.log(JSON.stringify(r, null, 2));
    } else {
      const r = await tcr.call("DescribeRepositoryOwnerPersonal", { Offset: 0, Limit: 100 });
      console.log(JSON.stringify(r, null, 2));
    }
  }

  if (a.ssmCosBucket) {
    const ssm = new AgsApi({
      credentials,
      region: "ap-shanghai",
      host: "ssm.tencentcloudapi.com",
      service: "ssm",
      version: "2019-09-23",
    });
    const r = await ssm.call("GetSecretValue", {
      SecretName: a.secretName,
      ...(a.secretVersion ? { VersionId: a.secretVersion } : {}),
    });
    const parsed = JSON.parse(r.SecretString);
    if (!parsed.COS_BUCKET) throw new Error(`secret ${a.secretName} has no COS_BUCKET`);
    console.log(parsed.COS_BUCKET);
  }

  if (a.cosEnsurePrefix) {
    const ssm = new AgsApi({
      credentials,
      region: "ap-shanghai",
      host: "ssm.tencentcloudapi.com",
      service: "ssm",
      version: "2019-09-23",
    });
    const r = await ssm.call("GetSecretValue", {
      SecretName: a.secretName,
      ...(a.secretVersion ? { VersionId: a.secretVersion } : {}),
    });
    const parsed = JSON.parse(r.SecretString);
    const bucket = a.mountBucket || parsed.COS_BUCKET;
    const region = parsed.COS_REGION || "ap-shanghai";
    const key = `${a.mountPath.replace(/^\/+/, "").replace(/\/+$/, "")}/.keep`;
    const host = `${bucket}.cos.${region}.myqcloud.com`;
    const url = `https://${host}/${key.split("/").map(encodeURIComponent).join("/")}`;
    const authorization = cosAuthorization({
      secretId: parsed.COS_SECRET_ID,
      secretKey: parsed.COS_SECRET_KEY,
      method: "PUT",
      key,
      host,
    });
    const res = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: authorization,
        "Content-Length": "0",
        "Content-Type": "application/octet-stream",
        Host: host,
      },
      signal: AbortSignal.timeout(30_000),
    });
    console.log(`COS PUT ${key}: HTTP ${res.status}`);
    await res.body?.cancel();
    if (res.status >= 300) throw new Error(`COS PUT failed: HTTP ${res.status}`);
  }

  if (a.quota) {
    const r = await api.call("DescribeQuotaOverview");
    console.log("=== DescribeQuotaOverview ===");
    console.log(JSON.stringify(r, null, 2));
  }
  if (a.tools) {
    const r = await api.call("DescribeSandboxToolList");
    console.log("=== DescribeSandboxToolList ===");
    console.log(JSON.stringify(r, null, 2));
  }
  if (a.instances) {
    const r = await api.call("DescribeSandboxInstanceList", { MaxResults: 100 });
    console.log("=== DescribeSandboxInstanceList ===");
    console.log(JSON.stringify(r, null, 2));
  }

  if (a.cleanup) {
    const instances = await listAllTestInstances(api);
    console.log(`cleanup: ${instances.length} test instance(s)`);
    for (const instance of instances) {
      if (statusOf(instance) === "STOPPED") continue;
      try {
        await api.call("StopSandboxInstance", { InstanceId: instance.InstanceId });
        await waitStopped(api, instance.InstanceId);
        console.log(`cleaned ${instance.InstanceId}`);
      } catch (error) {
        console.log(`cleanup ${instance.InstanceId} failed: ${error.message}`);
      }
    }
  }

  if (a.deleteTool) {
    let toolId = a.toolId;
    if (!toolId) {
      const list = await api.call("DescribeSandboxToolList");
      toolId = list.SandboxToolSet?.find((tool) => tool.ToolName === a.toolName)?.ToolId;
    }
    if (!toolId) throw new Error(`tool ${a.toolName} not found`);
    await api.call("DeleteSandboxTool", { ToolId: toolId });
    console.log(`deleted tool ${a.toolName} (${toolId})`);
  }

  if (a.deleteRole) {
    const cam = new AgsApi({
      credentials,
      region: "ap-shanghai",
      host: "cam.tencentcloudapi.com",
      service: "cam",
      version: "2019-01-16",
    });
    for (const policy of ["QcloudCCRReadOnlyAccess", "QcloudTCRReadOnlyAccess", "QcloudCOSReadOnlyAccess"]) {
      try {
        await cam.call("DetachRolePolicy", { DetachRoleName: a.roleName, PolicyName: policy }, { retries: 0 });
      } catch (error) {
        console.log(`detach ${policy} skipped: ${error.code}`);
      }
    }
    await cam.call("DeleteRole", { RoleName: a.roleName }, { retries: 0 });
    console.log(`deleted role ${a.roleName}`);
  }

  if (a.ensureRole) {    const cam = new AgsApi({
      credentials,
      region: "ap-shanghai",
      host: "cam.tencentcloudapi.com",
      service: "cam",
      version: "2019-01-16",
    });
    const trust = JSON.stringify({
      version: "2.0",
      statement: [{
        action: "sts:AssumeRole",
        effect: "allow",
        principal: { service: ["sandboxtool.ags.cloud.tencent.com"] },
      }],
    });
    let role = null;
    try {
      const got = await cam.call("GetRole", { RoleName: a.roleName }, { retries: 0 });
      role = got.RoleInfo ?? got.Role ?? got;
      console.log(`role exists: ${a.roleName}`);
    } catch (error) {
      if (!/ResourceNotFound|NotFound|NotExist/i.test(error.code ?? "")) throw error;
      console.log(`creating role ${a.roleName}`);
      await cam.call("CreateRole", {
        RoleName: a.roleName,
        PolicyDocument: trust,
        Description: "InnoScale AGS cold-start: pull runtime images from CCR/TCR",
        ConsoleLogin: 0,
      }, { retries: 0 });
      const got = await cam.call("GetRole", { RoleName: a.roleName }, { retries: 0 });
      role = got.RoleInfo ?? got.Role ?? got;
    }
    for (const policy of ["QcloudCCRReadOnlyAccess", "QcloudTCRReadOnlyAccess", "QcloudCOSReadOnlyAccess"]) {
      try {
        await cam.call("AttachRolePolicy", { AttachRoleName: a.roleName, PolicyName: policy }, { retries: 0 });
        console.log(`attached ${policy}`);
      } catch (error) {
        console.log(`attach ${policy} skipped: ${error.code}`);
      }
    }
    const arn = role?.RoleArn ?? "?";
    console.log(JSON.stringify({ RoleName: a.roleName, RoleArn: arn }, null, 2));
    a.roleArn = arn;
  }

  if (a.createTool) {
    const spec = toolSpec(a);
    console.log("=== CreateSandboxTool ===");
    console.log(JSON.stringify({ ...spec, ClientToken: "<redacted>" }, null, 2));
    const r = await api.call("CreateSandboxTool", spec, { timeoutMs: 60_000, retries: 0 });
    console.log(JSON.stringify(r, null, 2));
  }

  if (a.run) {
    const meta = {
      date: nowIso(),
      region: a.region,
      toolName: a.toolName,
      toolType: a.toolType,
      image: a.image,
      registryType: a.registryType,
      port: a.port,
      healthPath: a.healthPath,
      timeout: a.timeout,
      mountBucket: a.mountBucket ?? null,
      mountPath: a.mountBucket ? a.mountPath : null,
      roleArn: a.roleArn ? "<set>" : null,
    };
    const { runId, records } = await runRounds(api, a, { rounds: a.rounds, withMount: Boolean(a.mountBucket) });
    writeResults(a, runId, records, meta);
    console.log("\n=== Summary ===");
    printStats("start (request -> RUNNING)", records, "startMs");
    printStats("token", records, "tokenMs");
    printStats("healthy", records, "healthyMs");
    printStats("total (request -> healthy)", records, "totalMs");
    const failed = records.filter((r) => r.error).length;
    console.log(`rounds=${records.length} failed=${failed}`);
    const digests = [...new Set(records.map((r) => r.imageDigest).filter(Boolean))];
    if (digests.length) console.log(`imageDigest: ${digests.join(", ")}`);
  }

  if (a.pauseResume) {
    const meta = {
      date: nowIso(),
      region: a.region,
      toolName: a.toolName,
      image: a.image,
      port: a.port,
      healthPath: a.healthPath,
      timeout: a.timeout,
      mountBucket: a.mountBucket ?? null,
    };
    const { runId, records } = await pauseResumeRounds(api, a, { rounds: a.rounds });
    writeResults(a, runId, records, meta, "pause-resume");
    console.log("\n=== Pause/resume summary ===");
    printStats("cold start", records, "coldMs");
    printStats("pause", records, "pauseMs");
    printStats("resume to RUNNING", records, "resumeRunningMs");
    printStats("resume to healthy", records, "resumeHealthyMs");
    console.log(`rounds=${records.length} failed=${records.filter((r) => r.error).length}`);
  }

  if (a.snapshotTest) {
    const record = await snapshotTest(api, a);
    fs.mkdirSync(a.output, { recursive: true });
    fs.writeFileSync(path.join(a.output, "snapshot-test.json"), JSON.stringify(record, null, 2), "utf8");
    console.log(JSON.stringify(record, null, 2));
  }

  if (!a.quota && !a.tools && !a.instances && !a.cleanup && !a.deleteTool && !a.createTool && !a.run && !a.pauseResume && !a.snapshotTest && !a.camRoles && !a.ensureRole && !a.deleteRole && !a.ssmCosBucket && !a.cosEnsurePrefix && !a.tcrRepos && !a.tcrTags && !a.tcrInstances) {
    usage();
  }
}

main().catch((error) => {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
});

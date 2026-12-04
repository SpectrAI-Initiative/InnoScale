import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Port the runtime image listens on inside the container. */
export const DEFAULT_PORT = 4096;
/** The only provider a runtime is configured with: the control plane's LLM Relay. */
export const PROVIDER_ID = "innoscale";
export const DEFAULT_MODEL = "innoscale-relay";

/**
 * What a runtime needs from its environment: the Relay it sends model requests to, and something that
 * admits requests at all, the server password the Gateway presents or the key it checks the Gateway's
 * tickets against. A password is optional on purpose: everything inside the sandbox runs as the same
 * user as the server, so a password it is given is one an agent tool could read. Without one the
 * server makes up a password that nobody knows, and tickets are the only way in. Missing values are
 * a mistake, so they fail loudly here rather than turning into an empty configuration.
 */
export function assertAccess(access) {
  const { password, relayUrl, relayKey, model = DEFAULT_MODEL } = access;
  for (const [name, value] of Object.entries({ relayUrl, relayKey })) {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`The runtime needs a ${name}, but got ${JSON.stringify(value)}`);
    }
  }
  if (password !== undefined && (typeof password !== "string" || password.length === 0)) {
    throw new Error(`The runtime's password, when it is given, must be a non-empty string, but got ${JSON.stringify(password)}`);
  }
  if (password === undefined && !access.ticket) {
    throw new Error("The runtime needs a password or a ticket key: with neither, nothing could reach it");
  }
  return { password, relayUrl, relayKey, model };
}

/**
 * Statements that make the Relay the one provider in use, as the image's entrypoint writes them. OpenCode
 * brings providers of its own from the catalog in the binary, one of which serves models that need no
 * credential at all, from a public endpoint: without these every client is offered those beside the
 * Relay's model. A later statement decides over an earlier one, so they come after any the control plane
 * passes, and nothing it passes turns another one on either.
 */
export const PROVIDER_LOCKDOWN = [
  { action: "provider.use", resource: "*", effect: "deny" },
  { action: "provider.use", resource: PROVIDER_ID, effect: "allow" },
];

/**
 * The OpenCode configuration the runtime image renders from its environment. One provider, pointing
 * at the Relay, so model requests have nowhere else to go; and, when the control plane sets them, its
 * permission rules (see `rulesEnvironment`).
 */
export function runtimeConfig(input) {
  const { relayUrl, relayKey, model } = assertAccess(input);
  const { permissions, policies } = input;
  return JSON.stringify({
    model: `${PROVIDER_ID}/${model}`,
    small_model: `${PROVIDER_ID}/${model}`,
    share: "disabled",
    providers: {
      [PROVIDER_ID]: {
        name: "InnoScale",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: relayUrl, apiKey: relayKey },
        models: {
          [model]: { name: model, limit: { context: 200_000, output: 32_000 } },
        },
      },
    },
    ...(permissions?.length ? { permissions } : {}),
    policies: [...(policies ?? []), ...PROVIDER_LOCKDOWN],
  });
}

/**
 * The control plane's permission rules (requirement F7), as the image's two variables: `permissions`
 * are the rules every agent of the sandbox starts with, which a session's own `permissions` come after;
 * `policies` are decided after everything else, so neither a session nor a saved approval lifts them.
 * Each is an array of `{ action, resource, effect }`.
 */
export function rulesEnvironment(access) {
  const env = {};
  if (access.permissions?.length) env.INNOSCALE_PERMISSIONS = JSON.stringify(access.permissions);
  if (access.policies?.length) env.INNOSCALE_POLICIES = JSON.stringify(access.policies);
  return env;
}

/** Environment variables the runtime image documents in pins/<pinId>/README.md. */
export function imageEnvironment(input) {
  const { password, relayUrl, relayKey, model } = assertAccess(input);
  return {
    // Absent when there is none: the server then makes one up that nobody knows.
    ...(password === undefined ? {} : { OPENCODE_SERVER_PASSWORD: password }),
    INNOSCALE_RELAY_BASE_URL: relayUrl,
    INNOSCALE_RELAY_API_KEY: relayKey,
    INNOSCALE_RELAY_MODEL: model,
    ...ticketEnvironment(input),
    ...rulesEnvironment(input),
  };
}

/**
 * What the image needs to accept the Gateway's tickets: the Ed25519 public key the control plane signs with, and
 * the sandbox's own id, which every ticket must name. Nothing when no key is configured, and tickets are refused.
 */
export function ticketEnvironment(access) {
  if (!access.ticket) return {};
  return { INNOSCALE_TICKET_PUBLIC_KEY: access.ticket.publicKey, INNOSCALE_SANDBOX_ID: access.ticket.sandboxId };
}

/** Where the runtime image reads credentials passed as files, through its `*_FILE` variables. */
export const SECRETS_DIR = "/run/secrets";
/** Where the image expects the Broker's two mounts, the workspace and the L2 data directory. */
export const CONTAINER_WORKSPACE = "/workspace";
export const CONTAINER_DATA_DIR = "/data/opencode";
/** Where the image's entrypoint writes OpenCode's global configuration, with the Relay key in it. */
export const CONTAINER_CONFIG_DIR = `${CONTAINER_DATA_DIR}/config/opencode`;
/**
 * OpenCode's system configuration directory inside the image (upstream's `systemDirectory()`). A
 * document the Broker mounts here, read-only, is upstream's "managed" layer: its `policies` outrank
 * every other document, and the sandbox's own user cannot change the file. The directory belongs to
 * root; Docker creates it when the file is mounted.
 */
export const MANAGED_CONFIG_DIR = "/etc/opencode";
export const MANAGED_CONFIG_FILE = `${MANAGED_CONFIG_DIR}/opencode.json`;

/**
 * The credentials as files under `dataDir/secrets`, and the variables that point at them. This is how
 * the Broker should pass them: a value given with `docker run -e` stays readable in the container's
 * configuration. Each file ends with a newline on purpose; the image drops it. The ticket public key
 * is not a secret, but when one is configured it travels the same way; a password only when there is
 * one, which is the better case.
 */
export function secretFiles(dataDir, access) {
  const { password, relayKey } = assertAccess(access);
  const directory = path.join(dataDir, "secrets");
  fs.mkdirSync(directory, { recursive: true });
  const env = {};
  const files = [["INNOSCALE_RELAY_API_KEY", relayKey]];
  if (password !== undefined) files.unshift(["OPENCODE_SERVER_PASSWORD", password]);
  if (access.ticket) files.push(["INNOSCALE_TICKET_PUBLIC_KEY", access.ticket.publicKey]);
  for (const [name, value] of files) {
    // Readable by any uid: these are throwaway credentials for one run, and the image runs as uid 1000.
    fs.writeFileSync(path.join(directory, name), `${value}\n`, { mode: 0o644 });
    env[`${name}_FILE`] = `${SECRETS_DIR}/${name}`;
  }
  return { directory, env };
}

/**
 * The Broker's mounts for one runtime container: the workspace, the L2 data directory, the credential
 * files when they are used, and, with `access.managedPolicies`, the control plane's own policy
 * document at OpenCode's system configuration path, read-only. `policies` are the sandbox's rules,
 * which it could in principle rewrite; `managedPolicies` are the ones it cannot.
 */
export function managedConfigFile(dataDir, access) {
  if (!access.managedPolicies?.length) return undefined;
  const directory = path.join(dataDir, "managed");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "opencode.json");
  // Readable by any uid: it holds no secret, and the image runs as uid 1000.
  fs.writeFileSync(file, `${JSON.stringify({ policies: access.managedPolicies }, null, 2)}\n`, { mode: 0o644 });
  return file;
}

/**
 * `docker run` arguments for one runtime container: the mounts the Broker gives it (the workspace
 * and the L2 data directory, plus the credential files when they are used), the Relay address and
 * the credentials, as files by default or, with `secrets: "env"`, as plain variables. Its port is
 * published on this machine's loopback, and the Relay on the host is `host.docker.internal`. With
 * `network`, the container goes on that network instead and on nothing else: no published port, no
 * host name (`startDockerRuntime` with `noEgress` says why, and what reaches it then).
 */
export function dockerRunArgs({ image, port, name, access, workspace, dataDir, secrets = "files", network }) {
  assertAccess(access);
  const mounts = [
    { source: workspace, target: CONTAINER_WORKSPACE },
    { source: path.join(dataDir, "container-data"), target: CONTAINER_DATA_DIR },
  ];
  const managed = managedConfigFile(dataDir, access);
  if (managed) mounts.push({ source: managed, target: MANAGED_CONFIG_FILE, readOnly: true });
  let env;
  if (secrets === "files") {
    const files = secretFiles(dataDir, access);
    mounts.push({ source: files.directory, target: SECRETS_DIR, readOnly: true });
    env = {
      // The sandbox id names the container in every ticket; the key itself comes from a file.
      ...(access.ticket ? { INNOSCALE_SANDBOX_ID: access.ticket.sandboxId } : {}),
      INNOSCALE_RELAY_BASE_URL: access.relayUrl,
      INNOSCALE_RELAY_MODEL: access.model ?? DEFAULT_MODEL,
      // The rules are not secrets, so they travel as variables either way.
      ...rulesEnvironment(access),
      ...files.env,
    };
  } else {
    env = imageEnvironment(access);
  }
  return [
    "run",
    "--rm",
    "--detach",
    "--name",
    name,
    ...(network
      ? ["--network", network]
      : [
          "--publish",
          `127.0.0.1:${port}:${DEFAULT_PORT}`,
          // A container reaches the Relay on the host through this name, not through its own loopback.
          "--add-host=host.docker.internal:host-gateway",
        ]),
    ...mounts.flatMap(({ source, target, readOnly }) => [
      "--volume",
      `${path.resolve(source)}:${target}${readOnly ? ":ro" : ""}`,
    ]),
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    image,
  ];
}

export function basicAuth(password) {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
}

export async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Minimal HTTP + SSE client for the OpenCode API, authenticated the way the Gateway will be.
 *
 * Each SSE frame is normalized to `{ id, type, created, location, payload, envelope }`. The
 * pinned upstream sends only `data:` lines: the event name is the `type` field of the JSON body
 * and the event's own fields are under `data`, which this client exposes as `payload`.
 */
export function createClient({ baseUrl, password, ticket }) {
  // The Gateway presents a fresh ticket per request; `ticket` makes one. Without it, the server password is
  // used; without either, the request goes as a browser's would without the Gateway, and is meant to be refused.
  const headers = () => {
    if (ticket) return { authorization: `Bearer ${ticket()}` };
    return password === undefined ? {} : { authorization: basicAuth(password) };
  };
  return {
    baseUrl,
    async request(method, route, body) {
      const response = await fetch(baseUrl + route, {
        method,
        headers: {
          ...headers(),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      return { status: response.status, data: text ? parseJson(text) : undefined, text };
    },
    async subscribe(route) {
      const controller = new AbortController();
      const response = await fetch(baseUrl + route, { headers: headers(), signal: controller.signal });
      if (!response.ok) throw new Error(`${route} answered ${response.status}: ${await response.text()}`);
      // A stream of events, and nothing else that answers 200.
      const type = response.headers.get("content-type") ?? "";
      if (!type.startsWith("text/event-stream")) {
        controller.abort();
        throw new Error(`${route} answered ${response.status} as ${type || "nothing typed"}, not a stream of events`);
      }
      // The reader is taken here, at once, and not when the first event is asked for. The client library cancels
      // the body of a Response that is collected while its body is neither locked nor read; a subscription whose
      // first read came only after a prompt was answered (most of a second) so lost its stream, empty, in about
      // one sandbox in twenty whenever a collection fell in that time (found in the fourteenth round, by the
      // library's own reason: "Response object has been garbage collected"). A locked body is left alone: the
      // reader keeps the stream, and the generator keeps the reader.
      return {
        events: sse(response.body.getReader()),
        close: () => controller.abort(),
      };
    },
  };
}

async function* sse(reader) {
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    // SSE allows LF, CRLF and CR line endings. Normalize to LF, keeping a trailing CR that may
    // turn out to be the first half of a CRLF split across chunks.
    let text = buffer + decoder.decode(value, { stream: true });
    const trailingCR = text.endsWith("\r");
    if (trailingCR) text = text.slice(0, -1);
    buffer = text.replace(/\r\n?/g, "\n") + (trailingCR ? "\r" : "");
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const frame = { event: "message", id: undefined, data: "" };
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) frame.event = line.slice(6).trim();
        else if (line.startsWith("data:")) frame.data += (frame.data ? "\n" : "") + line.slice(5).replace(/^ /, "");
        else if (line.startsWith("id:")) frame.id = line.slice(3).trim();
      }
      if (!frame.data) {
        boundary = buffer.indexOf("\n\n");
        continue;
      }
      const envelope = parseJson(frame.data);
      yield {
        id: envelope?.id ?? frame.id,
        type: envelope?.type ?? frame.event,
        created: envelope?.created,
        location: envelope?.location,
        payload: isRecord(envelope) && "data" in envelope ? envelope.data : envelope,
        envelope,
      };
      boundary = buffer.indexOf("\n\n");
    }
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Runs a locally built CLI the way the image's entrypoint would: the configuration in OpenCode's
 * global config file, only the server password in the environment, and a private home.
 */
export async function startLocalRuntime({ binary, port, workspace, dataDir, access, config, log = console.log }) {
  const home = path.join(dataDir, "home");
  const xdg = Object.fromEntries(
    ["DATA", "CONFIG", "CACHE", "STATE"].map((name) => [`XDG_${name}_HOME`, path.join(dataDir, name.toLowerCase())]),
  );
  const configDirectory = path.join(xdg.XDG_CONFIG_HOME, "opencode");
  for (const dir of [workspace, home, configDirectory, ...Object.values(xdg)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(configDirectory, "opencode.json"), config ?? runtimeConfig(access), { mode: 0o600 });
  const env = {
    ...process.env,
    // The password only when the Broker gives one; without it the server makes up its own.
    ...(access.password === undefined ? {} : { OPENCODE_SERVER_PASSWORD: access.password }),
    // The public key is not a secret, so tools may see it.
    ...ticketEnvironment(access),
    // The pin's patch confines every request to the workspace, as the image does with its own value.
    INNOSCALE_WORKSPACE_DIR: workspace,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    // The image's entrypoint sets the same three. The last takes OpenCode's own free models out of the
    // catalog: each list of models is built before the configuration's policies are taken up, and for a
    // moment after a place is asked about for the first time those models were offered.
    OPENCODE_DISABLE_FREE_MODELS: "1",
    HOME: home,
    USERPROFILE: home,
    ...xdg,
  };
  // Tools inherit this environment, so nothing secret beyond the password may be in it.
  for (const name of [
    "INNOSCALE_RELAY_API_KEY",
    "INNOSCALE_RELAY_BASE_URL",
    "INNOSCALE_RELAY_MODEL",
    "INNOSCALE_PERMISSIONS",
    "INNOSCALE_POLICIES",
    "OPENCODE_CONFIG_CONTENT",
  ]) {
    delete env[name];
  }
  const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: workspace,
    detached: process.platform !== "win32",
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines = [];
  child.stdout.on("data", (part) => lines.push(String(part)));
  child.stderr.on("data", (part) => lines.push(String(part)));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.once("error", (error) => lines.push(`spawn failed: ${error.message}\n`));
  log(`runtime pid ${child.pid} on 127.0.0.1:${port}`);

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    logs: () => lines.join(""),
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          // The server leads its own process group, so agent-spawned commands stop with it.
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            child.kill("SIGTERM");
          }
        }
        await Promise.race([exited, sleep(10_000)]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      await exited;
    },
  };
}

/** Port the link container listens on for the Relay, inside a sandbox's own network (`noEgress` below). */
export const LINK_RELAY_PORT = 8080;

/** Under `noEgress`, the sandbox's own network and the link container's name, from the sandbox's. */
export const sandboxNetwork = (name) => `${name}-sandbox`;
export const linkContainer = (name) => `${name}-link`;

/**
 * Runs the image under Docker the way the Broker does, publishing its port on loopback only.
 *
 * With `noEgress` the container stands on a Docker network marked internal instead: nothing on it reaches
 * the host or the Internet, and the host does not reach it, which is a sandbox in a private cloud network
 * that is given nothing but the Relay. A test's Relay is on the host, so a second container of the same
 * image (`link.py`, run by the image's python3) stands on that network and on the ordinary one and forwards
 * both ways: the test's requests in, the sandbox's model calls out. The port published on loopback is then
 * the link's, and the Relay the sandbox is told of is the link's. A whole run in that shape proves that the
 * image needs nothing from the network but the Relay.
 */
export async function startDockerRuntime({
  image,
  port,
  name,
  access,
  workspace,
  dataDir,
  secrets = "files",
  noEgress = false,
}) {
  // The image runs as uid 1000, which is not necessarily this user's uid on a Linux host.
  for (const directory of [workspace, path.join(dataDir, "container-data")]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.chmodSync(directory, 0o777);
  }
  let network;
  let link;
  if (noEgress) {
    network = sandboxNetwork(name);
    link = linkContainer(name);
    const docker = (args) => {
      const done = spawnSync("docker", args, { encoding: "utf8" });
      if (done.status !== 0) throw new Error(`docker ${args.slice(0, 2).join(" ")} exited ${done.status}: ${done.stderr}`);
      return done.stdout.trim();
    };
    docker(["network", "create", "--internal", network]);
    // Where Docker already mounts this run's files from, so the script needs no share of its own.
    const script = path.join(dataDir, "link.py");
    fs.copyFileSync(fileURLToPath(new URL("./link.py", import.meta.url)), script);
    try {
      docker([
        "run",
        "--rm",
        "--detach",
        "--name",
        link,
        "--add-host=host.docker.internal:host-gateway",
        // The sandbox's port, for this machine to reach it by; then the Relay's, for the sandbox to.
        "--publish",
        `127.0.0.1:${port}:${DEFAULT_PORT}`,
        "--volume",
        `${path.resolve(script)}:/innoscale-link.py:ro`,
        "--entrypoint",
        "python3",
        image,
        "/innoscale-link.py",
        String(DEFAULT_PORT),
        name,
        String(DEFAULT_PORT),
        String(LINK_RELAY_PORT),
        "host.docker.internal",
        new URL(access.relayUrl).port,
      ]);
      docker(["network", "connect", network, link]);
    } catch (error) {
      spawnSync("docker", ["network", "rm", network], { stdio: "ignore" });
      throw error;
    }
    access = { ...access, relayUrl: `http://${link}:${LINK_RELAY_PORT}/v1` };
  }
  const args = dockerRunArgs({ image, port, name, access, workspace, dataDir, secrets, network });
  const started = spawnSync("docker", args, { encoding: "utf8" });
  if (started.status !== 0) {
    if (link) spawnSync("docker", ["stop", "--time", "2", link], { stdio: "ignore" });
    if (network) spawnSync("docker", ["network", "rm", network], { stdio: "ignore" });
    throw new Error(`docker run exited ${started.status}: ${started.stderr}`);
  }
  return {
    name,
    baseUrl: `http://127.0.0.1:${port}`,
    ...(noEgress ? { network, link } : {}),
    logs: () => {
      const logs = spawnSync("docker", ["logs", name], { encoding: "utf8" });
      return `${logs.stdout ?? ""}${logs.stderr ?? ""}`;
    },
    stop: async () => {
      // A plain stop, as the Broker stops a sandbox before it takes a checkpoint: the server closes its
      // database. What is left running after that is removed.
      spawnSync("docker", ["stop", "--time", "10", name], { stdio: "ignore" });
      spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
      if (link) spawnSync("docker", ["stop", "--time", "2", link], { stdio: "ignore" });
      if (network) spawnSync("docker", ["network", "rm", network], { stdio: "ignore" });
    },
  };
}

/**
 * For a runtime started with `noEgress`, what can be read back of it: the networks its container is on
 * and whether its own is marked internal; and which of a few destinations answered from inside the
 * sandbox, by address and by name, this host's own Relay port among them. A check reports this rather
 * than trusting the setup.
 */
export function noEgressFacts(runtime, { relayPort }) {
  const docker = (args) => spawnSync("docker", args, { encoding: "utf8" });
  const attached = Object.keys(JSON.parse(docker(["inspect", runtime.name, "--format", "{{json .NetworkSettings.Networks}}"]).stdout));
  const internal = docker(["network", "inspect", "--format", "{{.Internal}}", runtime.network]).stdout.trim();
  const inside = (command) => {
    // As the runtime's own user: the image starts as root, and the question is what the sandbox's own
    // processes can reach.
    const done = docker(["exec", "--user", "1000", runtime.name, "sh", "-c", `${command}; echo " exit=$?"`]);
    return `${done.stdout}${done.stderr}`;
  };
  const destinations = [
    ["1.1.1.1", "curl -s -m 5 -o /dev/null https://1.1.1.1"],
    ["223.5.5.5", "curl -s -m 5 -o /dev/null https://223.5.5.5"],
    ["example.com", "curl -s -m 5 -o /dev/null https://example.com"],
    ["this host's own Relay port", `curl -s -m 5 -o /dev/null http://host.docker.internal:${relayPort}/v1/models`],
  ];
  // curl exits 0 only when it got an answer; 6 is a name it could not resolve, 7 a connection it could not make.
  const reached = destinations.filter(([, command]) => /exit=0\s*$/.test(inside(command))).map(([where]) => where);
  const link = docker(["logs", runtime.link]);
  return {
    attached,
    internal,
    reached,
    // The Relay as the sandbox was told of it, and whether the link says it forwards there.
    relay: /Relay ([^\s,]+)/.exec(runtime.logs())?.[1],
    linked: /innoscale-link: .*to host\.docker\.internal:\d+/.test(`${link.stdout}${link.stderr}`),
  };
}

/**
 * Waits for Docker's own health check to report `healthy`, as the Broker will before it hands out
 * a sandbox. The image checks every 30 seconds, so the first verdict arrives about that late.
 */
export async function waitForHealth(name, { timeoutMs = 90_000, intervalMs = 2_000 } = {}) {
  const inspect = (format) =>
    spawnSync("docker", ["inspect", name, "--format", format], { encoding: "utf8" }).stdout.trim();
  const deadline = Date.now() + timeoutMs;
  let status = "unknown";
  while (Date.now() < deadline) {
    status = inspect("{{.State.Health.Status}}") || "unknown";
    if (status === "healthy" || status === "unhealthy") break;
    await sleep(intervalMs);
  }
  const probes = inspect("{{range .State.Health.Log}}{{.ExitCode}} {{.Output}}\n{{end}}");
  return { status, probes };
}

/**
 * Polls `/api/info` until the runtime answers, or fails with the tail of its log. A `runtime` that
 * tells whether the container is still running (`running`, asked every few seconds: `docker inspect`
 * is not cheap) makes the wait end at once when it has ended, with what it said.
 */
export async function waitUntilReady(client, runtime, { timeoutMs = 90_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let asked = 0;
  while (Date.now() < deadline) {
    try {
      const info = await client.request("GET", "/api/info");
      if (info.status === 200) return info.data;
    } catch {
      // Not listening yet.
    }
    if (runtime.running && Date.now() - asked > 3_000) {
      asked = Date.now();
      if (!runtime.running()) {
        throw new Error(`the runtime ended before it answered /api/info\n${runtime.logs().slice(-2000)}`);
      }
    }
    await sleep(300);
  }
  throw new Error(`the runtime did not answer /api/info within ${timeoutMs} ms\n${runtime.logs().slice(-2000)}`);
}

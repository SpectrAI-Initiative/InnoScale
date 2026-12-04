import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APP_MANIFEST, APP_SERVER_URL, IMAGE_LABEL } from "../build.mjs";
import { run } from "../exec.mjs";
import { startGateway } from "../gateway.mjs";
import { appendHistory, readJson, readPin, resolvePinId, toPosix } from "../pins.mjs";
import { startRelay, TRIGGERS } from "../relay.mjs";
import { runRestoreChecks, runSmoke } from "../smoke.mjs";
import { createTicketIssuer, signTicket } from "../ticket.mjs";
import { databasePath, inspectDatabase } from "../checkpoint.mjs";
import { commitWorkspace } from "../disclosure.mjs";
import {
  CONTAINER_CONFIG_DIR,
  CONTAINER_DATA_DIR,
  CONTAINER_WORKSPACE,
  DEFAULT_MODEL,
  DEFAULT_PORT,
  LINK_RELAY_PORT,
  MANAGED_CONFIG_DIR,
  MANAGED_CONFIG_FILE,
  PROVIDER_ID,
  SECRETS_DIR,
  basicAuth,
  createClient,
  dockerRunArgs,
  freePort,
  linkContainer,
  managedConfigFile,
  noEgressFacts,
  sleep,
  startDockerRuntime,
  startLocalRuntime,
  waitForHealth,
  waitUntilReady,
} from "../runtime.mjs";

/**
 * The control plane's forced deny, as the Broker sets it on a sandbox (requirement F7): the "other"
 * shell command of the smoke must never run, whatever the session asks for. It matches the tool call
 * as OpenCode names it for a policy, "<tool>:<command>". The sandbox's own rules also allow web
 * fetches, which the mounted document below forbids.
 */
export const SMOKE_POLICIES = [
  { action: "tool.use", resource: "shell:printf*", effect: "deny" },
  { action: "tool.use", resource: "webfetch:*", effect: "allow" },
];
/**
 * The control plane's own policy document, which the Broker mounts read-only at OpenCode's system
 * configuration path: upstream ranks it above every other document, and the sandbox's user cannot
 * rewrite it, unlike the file `INNOSCALE_POLICIES` ends up in. The web fetch is the sandbox's own rule
 * reversed; the web search needs no credential of its own, so this document is all that stops it.
 */
export const SMOKE_MANAGED_POLICIES = [
  { action: "tool.use", resource: "webfetch:*", effect: "deny" },
  { action: "tool.use", resource: "websearch:*", effect: "deny" },
];

/**
 * `docker exec` as the runtime's own user, uid 1000: what a command of the agent's can reach, not what
 * root can, for a check that asks the container itself. The image starts as root (its entrypoint starts
 * the server again as this user), so `docker exec` without it would go as root.
 */
const AS_RUNTIME = ["--user", "1000"];

// Where the server of an image keeps its log, under the data directory the Broker mounts.
const RUNTIME_LOG = `${CONTAINER_DATA_DIR}/data/opencode/log/opencode.log`;

/**
 * What the runtime of a container a check started said last, for a failure inside it. Its log reaches its
 * file a second and more behind what happened, so it is given two before it is read, as root, who can
 * read it whoever the check had the server run as.
 */
async function saidLast(name) {
  await sleep(2_000);
  const tail = run("docker", ["exec", name, "tail", "-n", "30", RUNTIME_LOG], { capture: true, allowFailure: true });
  if (tail.status !== 0) return "";
  const lines = tail.stdout
    .trim()
    .split("\n")
    .slice(-12)
    .map((line) =>
      line
        .replace(/^timestamp=\S+T(\d\d:\d\d:\d\d\.\d+)Z level=(\w+) run=\w+ /, "$1 $2 ")
        .replace(/ role=server/, "")
        .replace(/ http\.span=\d+/, "")
        .replace(/message=event event\.id=\S+ event\.created=\d+ event\.type=(\S+) event\.location\.\S+ event\.data=.*/, "event $1")
        .slice(0, 220),
    )
    .filter((line) => line !== "" && !line.includes("watcher "));
  return lines.length > 0 ? `\n     the runtime said last: ${lines.join(" | ")}` : "";
}

/**
 * Starts the mock relay, a mock Gateway and one runtime (a locally built executable or a Docker image),
 * runs the smoke flows through the Gateway against them, asks the runtime what a client the Gateway
 * admits can get out of it, then stops the runtime, reads the L2 database it left in its data directory
 * and starts it again on the same directory, as a sandbox is restored from a checkpoint. A JSON report
 * goes under `.build/smoke/`. An image gets the mounts the Broker gives it and, unless `secrets` is
 * "env", its credentials as files. With `password` false the Broker passes no server password at all,
 * the posture the pin recommends: the server makes one up that nobody knows, and tickets are the only
 * way in.
 */
export async function smoke(
  ctx,
  {
    pinId,
    binary,
    image,
    secrets = "files",
    password: withPassword = true,
    model = DEFAULT_MODEL,
    expectedVersion,
    // With an image: the sandbox on a network with no way out, the Relay reached through a link container.
    noEgress = false,
    dump = false,
    log = console.log,
  },
) {
  const pin = resolvePinId(ctx, pinId);
  if (noEgress && binary) throw new Error("--no-egress needs --image: it is a Docker network the sandbox is put on");
  const relayKey = crypto.randomBytes(24).toString("hex");
  const password = withPassword ? crypto.randomBytes(24).toString("base64url") : undefined;
  const relay = await startRelay({ apiKey: relayKey, model });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-smoke-"));
  const workspace = path.join(dataDir, "workspace");
  // The control plane's signing key for Runtime Tickets, made here for the run as its key service would.
  const issuer = createTicketIssuer();
  const sandboxId = `smoke-${process.pid}`;
  let runtime;
  let gateway;
  let result;
  // The named volumes a check makes, removed with everything else the run started.
  const volumes = [];
  // Set when the run is interrupted: no further check starts a container after it.
  let aborted = false;
  let stopped = false;
  /**
   * Stops everything the run started: the runtime, the Gateway's stand-in, the Relay, the volumes of the
   * checks, and any container of this run a check left behind. The end of the run calls it, and so does a
   * Ctrl-C, after which nothing of the run is left running on the machine.
   */
  const cleanup = async () => {
    if (stopped) return;
    stopped = true;
    process.removeListener("SIGINT", onInterrupt);
    if (runtime) await runtime.stop().catch(() => {});
    if (gateway) await gateway.close().catch(() => {});
    await relay.close();
    for (const volume of volumes) run("docker", ["volume", "rm", "--force", volume], { capture: true, allowFailure: true });
    const left = run("docker", ["ps", "-aq", "--filter", `name=^innoscale-opencode-smoke-${process.pid}`], {
      capture: true,
      allowFailure: true,
    })
      .stdout.trim()
      .split("\n")
      .filter(Boolean);
    if (left.length > 0) {
      log(`stopped ${left.length} container(s) of this run that were still there`);
      run("docker", ["rm", "--force", ...left], { capture: true, allowFailure: true });
    }
  };
  const onInterrupt = () => {
    aborted = true;
    log("interrupted: stopping the runtime, the Gateway, the Relay and every container of this run");
    cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onInterrupt);
  // What must never reach a client of the runtime: the Relay key always, the server password when there is one.
  const confidential = [relayKey, ...(password === undefined ? [] : [password])];
  // A ticket for whatever request follows, as the Gateway signs one per request it forwards.
  const ticketFor = (route) =>
    signTicket(issuer.privateKey, {
      sandboxId,
      opencodeSessionId: /\/api\/session\/([^/]+)/.exec(route)?.[1] ?? "any",
      userId: "smoke-browser",
    });
  const admitted = () => createClient({ baseUrl: runtime.baseUrl, ticket: () => ticketFor("") });
  const call = async (method, route, body, headers = {}) => {
    const response = await fetch(runtime.baseUrl + route, {
      method,
      headers: {
        ...headers,
        authorization: `Bearer ${ticketFor(route)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, text: await response.text() };
  };
  // A request whose body is not JSON, as the file write's is.
  const raw = async (method, route, body, contentType) => {
    const response = await fetch(runtime.baseUrl + route, {
      method,
      headers: { authorization: `Bearer ${ticketFor(route)}`, "content-type": contentType },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, text: await response.text() };
  };
  // Whether a file is there as the runtime sees it: in its container, or on this machine. A command run
  // in the container goes as the runtime's own user, uid 1000, as the agent's tools do: the image starts
  // as root, and what root can reach there says nothing about the runtime.
  const exists = async (file) =>
    binary
      ? fs.existsSync(file)
      : run("docker", ["exec", ...AS_RUNTIME, runtime.name, "test", "-e", file], { capture: true, allowFailure: true }).status === 0;
  // A link inside the workspace to a directory outside it, made where the runtime sees it. A local
  // executable on Windows has no right to make one.
  const link = binary
    ? undefined
    : async (target = outside[0]) => {
        run("docker", ["exec", ...AS_RUNTIME, runtime.name, "ln", "-sfn", target, `${CONTAINER_WORKSPACE}/escape`], { capture: true });
        return `${CONTAINER_WORKSPACE}/escape`;
      };

  // A container reaches the relay on the host, not on the container's own loopback.
  const access = {
    relayUrl: binary ? relay.url : relay.url.replace("127.0.0.1", "host.docker.internal"),
    relayKey,
    model,
    ticket: { publicKey: issuer.publicKey, sandboxId, privateKey: issuer.privateKey },
    policies: SMOKE_POLICIES,
    // Only an image has the system configuration path to mount the document at.
    ...(binary ? {} : { managedPolicies: SMOKE_MANAGED_POLICIES }),
    ...(password === undefined ? {} : { password }),
  };
  // Directories outside the workspace as the runtime names them: its own configuration and data, and the system's.
  const outside = binary
    ? [path.join(dataDir, "config", "opencode"), path.join(dataDir, "data"), path.dirname(dataDir)]
    : [CONTAINER_CONFIG_DIR, SECRETS_DIR, CONTAINER_DATA_DIR, "/etc", "/proc", "/home/opencode"];
  // The workspace is a git repository from the start, as the Broker's checkouts are: the runtime decides
  // whether a project supports worktrees the first time it loads the project.
  await commitWorkspace(workspace);
  const start = async (port) =>
    binary
      ? startLocalRuntime({ binary, port, workspace, dataDir, access, log })
      : startDockerRuntime({
          image,
          port,
          name: `innoscale-opencode-smoke-${process.pid}`,
          access,
          workspace,
          dataDir,
          secrets,
          noEgress,
        });
  const push = async (name, runCheck) => {
    // Interrupted: the next check starts nothing.
    if (aborted) return;
    try {
      const detail = await runCheck();
      result.checks.push({ name, ok: true, detail });
      log(`ok    ${name}${detail ? ` — ${detail}` : ""}`);
    } catch (error) {
      result.checks.push({ name, ok: false, error: error.message });
      log(`FAIL  ${name} — ${error.message}`);
    }
  };
  // A second container of the image, from `args` (`dockerRunArgs` with what a check changes about them),
  // waited for until its server answers, for `read` to look at; removed after, whatever `read` found.
  // Started without `--rm`, so that one that ended still has its last words for the readiness wait to say.
  const anotherContainer = async (name, port, args, read) => {
    prepareMounts(args);
    run("docker", args.filter((arg) => arg !== "--rm"), { capture: true });
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const client =
        password === undefined
          ? createClient({ baseUrl, ticket: () => ticketFor("/api/info") })
          : createClient({ baseUrl, password });
      await waitUntilReady(client, { logs: () => logsOf(name), running: () => runningOf(name) });
      return await read({ client, baseUrl, name });
    } catch (error) {
      throw new Error(error.message + (await saidLast(name)), { cause: error });
    } finally {
      run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
    }
  };

  try {
    // `opencode --version` prints "opencode 2.4.3"; an image carries its version as a label, and its tag
    // ends with the pin id, "v2.4.3".
    const labels = binary ? {} : imageLabels(image);
    const version =
      expectedVersion ??
      (binary
        ? /\d+\.\d+\.\d+/.exec(run(binary, ["--version"], { capture: true }).stdout)?.[0]
        : (labels.version ?? image.split(":").at(-1).replace(/^v/, "")));
    let port = await freePort();
    let startedAt = Date.now();
    runtime = await start(port);
    // With no password there is none to present: the smoke's own requests are admitted like the Gateway's.
    let client = password === undefined ? admitted() : createClient({ baseUrl: runtime.baseUrl, password });
    await waitUntilReady(client, runtime);
    const readyInMs = Date.now() - startedAt;
    // The Gateway's stand-in, which the session flows go through as the official App's requests do. It
    // reads the runtime's address per request, so it follows the restart below onto another port.
    const appDir = path.join(ctx.distAppDir, pin);
    gateway = await startGateway({
      appDir,
      pinId: pin,
      runtime: {
        get baseUrl() {
          return runtime.baseUrl;
        },
      },
      ticket: { privateKey: issuer.privateKey, sandboxId },
      log,
    });
    const gatewayClient = createClient({ baseUrl: `${gateway.url}${APP_SERVER_URL}`, ticket: () => "signed-by-the-gateway" });
    result = await runSmoke({
      client,
      gateway: { client: gatewayClient, requests: gateway.requests, policy: gateway.policy },
      relay,
      workspace,
      // A container knows the mounted workspace at its own path, not at this machine's.
      sessionDirectory: binary ? workspace : CONTAINER_WORKSPACE,
      secrets: confidential,
      // Whether the Broker passed a server password, for the auth check to say which case it proves.
      password: withPassword,
      ticket: { privateKey: issuer.privateKey, sandboxId },
      policies: SMOKE_POLICIES,
      managedPolicies: binary ? [] : SMOKE_MANAGED_POLICIES,
      model,
      expectedVersion: version,
      readyInMs,
      // The pin's record, and what the image says it was built from: an image or an App built from
      // another patch series than the pin's is not the build under test.
      pin: readPin(ctx, pin),
      image: binary ? undefined : labels,
      // The App build, when this machine has one for the pin: the same pin, version and patches as the runtime.
      app: fs.existsSync(path.join(appDir, APP_MANIFEST)) ? { dir: appDir, pinId: pin } : undefined,
      // What a client the Gateway admits can get out of the runtime (disclosure.mjs). The scan asks the
      // routes the runtime under test declares, which it serves itself; the vendored document stands in
      // when it does not.
      disclosure: {
        client: admitted(),
        call,
        openapi: await servedOpenapi(call, path.join(ctx.upstreamDir, pin, "packages", "protocol", "openapi.json")),
        outside,
        ...outsideFiles({
          binary,
          paths: binary ? path : path.posix,
          url: binary ? (file) => pathToFileURL(file).href : (file) => `file://${file}`,
          outside,
          // The runtime's own configuration and data directories, where the files that hold the Relay key are.
          config: binary ? path.join(dataDir, "config", "opencode") : CONTAINER_CONFIG_DIR,
          data: binary ? path.join(dataDir, "data") : path.join(CONTAINER_DATA_DIR, "data"),
          directory: binary ? workspace : CONTAINER_WORKSPACE,
          runtime,
          relay,
          raw,
          exists,
          link,
        }),
      },
      runtimeLog: () => runtime.logs(),
      dump,
      log,
    });
    result.pinId = pin;
    result.runtime = binary ? { binary } : { image, secrets, password: withPassword, noEgress: noEgress || undefined };
    if (!binary) {
      // Docker's health check resolves the password its own way, so its verdict is a check of its own.
      const health = await waitForHealth(runtime.name);
      const healthy = health.status === "healthy";
      result.checks.push({
        name: "container health check reports healthy",
        ok: healthy,
        ...(healthy ? {} : { error: `${health.status}: ${health.probes.trim()}` }),
      });
      log(`${healthy ? "ok  " : "FAIL"} container health check reports healthy${healthy ? "" : ` — ${result.checks.at(-1).error}`}`);
      // An agent in a repository commits, and git refuses to without an identity: the image gives it one.
      await push("git: a commit in the sandbox succeeds, under the identity the image set", async () => {
        const scratch = "/tmp/innoscale-smoke-identity";
        const commit = run(
          "docker",
          ["exec", ...AS_RUNTIME, runtime.name, "sh", "-c", `rm -rf ${scratch} && git init -q ${scratch} && cd ${scratch} && git commit --allow-empty -m smoke --quiet && git log -1 --format='%an <%ae>'`],
          { capture: true, allowFailure: true },
        );
        if (commit.status !== 0) {
          const said = `${commit.stderr}${commit.stdout}`.trim().slice(0, 300);
          throw new Error(`git commit failed: ${said}`);
        }
        const author = commit.stdout.trim();
        if (author !== "InnoScale Sandbox <sandbox@innoscale.invalid>") throw new Error(`the author is ${JSON.stringify(author)}`);
        return author;
      });
      // The image starts as root, and its entrypoint starts the server again as uid 1000. This container
      // was started with the image's default, so what runs in it says whether it did: the server, and
      // every process but tini, as uid 1000.
      await push("startup: started as root, the image's default, the server and all but tini run as uid 1000", async () => {
        // Docker's own health check runs as root for as long as it runs; it is not the image's doing.
        const every = processTable(runtime.name);
        const probe = probeProcesses(every);
        const processes = every.filter(({ pid }) => !probe.has(pid));
        const shown = processes.map(showProcess).join(" ");
        if (!processes.some(({ comm }) => comm === "opencode")) throw new Error(`no opencode process among ${shown}`);
        const stray = processes.filter(({ uid, comm }) => comm !== "tini" && Number(uid) !== 1000);
        if (stray.length > 0) throw new Error(`running as another uid than 1000: ${shown}`);
        const line = startupLine(runtime.logs());
        if (!line.includes("server user opencode (uid 1000)") || !line.includes("provider lockdown in")) {
          throw new Error(`the startup line does not say so: ${line.slice(0, 400)}`);
        }
        return `${processes.length} processes, the server as uid 1000 and tini, process 1, as root`;
      });
      // The other way a host may start it: as the runtime's user from the first instruction, with no root
      // in the container at all. The server is the same then, and only the daemon of Agent Sandbox loses
      // (it cannot start a command as any user but root).
      await push("startup: started as uid 1000, as a host that allows no root does, nothing runs as root and the server is the same", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-user`;
        const port = await freePort();
        const args = withOptions(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "user-workspace"),
            dataDir: path.join(dataDir, "user"),
            secrets,
          }),
          "--user",
          "1000:1000",
        );
        return anotherContainer(name, port, args, async () => {
          const processes = processTable(name);
          const shown = processes.map(showProcess).join(" ");
          if (processes.some(({ uid }) => Number(uid) !== 1000) || !processes.some(({ comm }) => comm === "opencode")) {
            throw new Error(`processes: ${shown}`);
          }
          const line = startupLine(logsOf(name));
          // No root, so no document of root's: the line says where the lockdown of the configuration lives then.
          if (
            !line.includes("server user opencode (uid 1000), envd off") ||
            !line.includes("provider lockdown in the runtime user's own configuration only, which the agent can rewrite")
          ) {
            throw new Error(`the startup line does not say so: ${line.slice(0, 400)}`);
          }
          return `${processes.length} processes, every one uid 1000`;
        });
      });
      // Root without the capability to change group cannot hand the server its own groups: rather than
      // start it with root's group, the entrypoint refuses and says how else to start the container.
      await push("startup: started as root with every capability dropped, it refuses to start and says why", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-nocaps`;
        const args = withOptions(
          dockerRunArgs({
            image,
            port: await freePort(),
            name,
            access,
            workspace: path.join(dataDir, "nocaps-workspace"),
            dataDir: path.join(dataDir, "nocaps"),
            secrets,
          }),
          "--cap-drop",
          "ALL",
        );
        const said = await refusedAtStart(args, name);
        if (!said.includes("started as root without the capability to change group")) {
          throw new Error(`its log does not say why: ${said}`);
        }
        return "exit 64, the log says to start the container with --user 1000:1000";
      });
      // The server takes its own working directory as the directory of a request that names none and of a
      // session made without one, and the perimeter admits the workspace and nothing above it. The image
      // names the workspace as its working directory, but a host that runs the launch command itself, as
      // Agent Sandbox does, need not start the container there: the entrypoint enters the workspace, so
      // that every such request lands in it wherever the host started.
      await push("startup: started from the root directory, as a host that runs the launch command itself may, a request that names no directory lands in the workspace", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-cwd`;
        const port = await freePort();
        const args = withOptions(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "cwd-workspace"),
            dataDir: path.join(dataDir, "cwd"),
            secrets,
          }),
          "--workdir",
          "/",
        );
        return anotherContainer(name, port, args, async ({ client }) => {
          // Where the server runs, as the kernel says of the server itself.
          const where = inside(
            name,
            'for d in /proc/[0-9]*; do [ "$(cat "$d/comm" 2>/dev/null)" = opencode ] && readlink "$d/cwd"; done',
          );
          const location = await client.request("GET", "/api/location");
          const session = await client.request("POST", "/api/session", {});
          const landed = location.data?.directory;
          // The session routes answer their value under `data`.
          const made = session.data?.data?.location?.directory;
          if (where !== CONTAINER_WORKSPACE || landed !== CONTAINER_WORKSPACE || made !== CONTAINER_WORKSPACE) {
            throw new Error(
              `the server runs in ${where || "a directory it will not name"}; /api/location answered ${location.status} ${landed ?? location.text.slice(0, 120)}, and a session made without a directory ${session.status} ${made ?? session.text.slice(0, 120)}`,
            );
          }
          return `the server runs in ${where}; /api/location and a session made without a directory both give it`;
        });
      });
      // The two directories the server works in may be volumes the host has just mounted: empty, and of
      // root's, as a fresh volume is. The server runs as uid 1000 and could write in neither. Started as
      // root, the entrypoint gives such a directory to the runtime user, so that a volume works as it is
      // mounted; a directory with something in it is somebody's, and is left as it is; started as another
      // user there is no root to give it away, and the entrypoint refuses it, saying why.
      await push("startup: started as root with an empty directory of root's where the workspace is, it is made the runtime user's and the sandbox runs", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-volume`;
        const port = await freePort();
        // Over the workspace, an empty tmpfs of root's: what a fresh volume of the host's looks like inside.
        const args = replacingMount(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "volume-workspace"),
            dataDir: path.join(dataDir, "volume"),
            secrets,
          }),
          CONTAINER_WORKSPACE,
          "--tmpfs",
          `${CONTAINER_WORKSPACE}:mode=0755`,
        );
        return anotherContainer(name, port, args, async () => {
          const owner = inside(name, `stat -c '%u:%g %a' ${CONTAINER_WORKSPACE}`);
          const written = inside(name, `echo written > ${CONTAINER_WORKSPACE}/written && echo yes`);
          if (owner !== "1000:1000 755" || written !== "yes") {
            throw new Error(`the workspace is ${owner || "not there"}, and uid 1000 ${written === "yes" ? "writes in it" : "cannot write in it"}`);
          }
          return `empty and root's, 755; now ${owner}, and uid 1000 writes in it`;
        });
      });
      await push("startup: started as uid 1000 with that same directory, it is refused at start and the log says to make it writable", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-volume-user`;
        const args = replacingMount(
          dockerRunArgs({
            image,
            port: await freePort(),
            name,
            access,
            workspace: path.join(dataDir, "volume-user-workspace"),
            dataDir: path.join(dataDir, "volume-user"),
            secrets,
          }),
          CONTAINER_WORKSPACE,
          "--user",
          "1000:1000",
          "--tmpfs",
          `${CONTAINER_WORKSPACE}:mode=0755`,
        );
        const said = await refusedAtStart(args, name);
        if (!said.includes(`${CONTAINER_WORKSPACE} is not writable by uid 1000`)) {
          throw new Error(`its log does not say why: ${said}`);
        }
        return "exit 64, the log names the directory and says to make it writable by that user";
      });
      // Agent Sandbox (腾讯云 AGS) manages a custom image through its own daemon, envd, which has to be in
      // the image and running there. The entrypoint starts it on request only: until the platform has
      // initialised it with its access token, whoever reaches its port can run commands and read the
      // runtime user's files, and the Relay key is a file of that user's. So nothing is to listen there
      // unasked.
      await push("ags: without INNOSCALE_ENVD nothing listens on envd's port, 49983", async () => {
        const code = inside(runtime.name, "curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:49983/health");
        if (code !== "000") throw new Error(`port 49983 answered ${code}`);
        const said = startupLine(runtime.logs());
        if (!said.endsWith("envd off")) throw new Error(`the startup line does not say envd off: ${said.slice(0, 300)}`);
        return "port 49983 answers nothing; the startup line says envd off";
      });
      if (noEgress) {
        // What the whole run above proves in this shape: the sandbox could reach the Relay and nothing else,
        // and the flows worked. This reads the facts back rather than trusting the setup.
        await push("network: the sandbox had no way out of its network, and reached nothing but the Relay", async () => {
          const facts = noEgressFacts(runtime, { relayPort: new URL(relay.url).port });
          if (facts.attached.length !== 1 || facts.attached[0] !== runtime.network || facts.internal !== "true") {
            throw new Error(`the sandbox is on ${facts.attached.join(", ") || "no network"}; ${runtime.network} internal=${facts.internal}`);
          }
          if (facts.reached.length > 0) throw new Error(`from inside the sandbox these answered: ${facts.reached.join(", ")}`);
          if (!facts.linked) throw new Error("the link container says it forwards nothing");
          return `on ${runtime.network} alone, which is internal; 1.1.1.1, 223.5.5.5, example.com and this host's own Relay port all unreachable from inside; the Relay reached at ${facts.relay}, through the link`;
        });
      }
      // The server would answer 500 to everything on a key it cannot use, the health check included, with
      // nothing in the log to say why; the entrypoint refuses such a key before starting the server.
      await push("startup: a ticket key that is not Ed25519 is refused at start, and the log says which variable", async () => {
        const args = dockerRunArgs({
          image,
          port: await freePort(),
          name: `innoscale-opencode-smoke-${process.pid}-badkey`,
          access: { ...access, ticket: { ...access.ticket, publicKey: "not-a-key" } },
          workspace: path.join(dataDir, "badkey-workspace"),
          dataDir: path.join(dataDir, "badkey"),
          secrets,
        });
        const said = await refusedAtStart(args, `innoscale-opencode-smoke-${process.pid}-badkey`);
        if (!said.includes("INNOSCALE_TICKET_PUBLIC_KEY must be an Ed25519 public key")) {
          throw new Error(`its log does not say why: ${said}`);
        }
        return "exit 64, the log names INNOSCALE_TICKET_PUBLIC_KEY";
      });
      // With neither a password nor a ticket key nothing could reach the server at all; the entrypoint says so
      // rather than start a server nobody can talk to.
      await push("startup: neither a password nor a ticket key is refused at start, and the log names both", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-nothing`;
        const args = withoutVariables(
          dockerRunArgs({ image, port: await freePort(), name, access, workspace, dataDir, secrets }),
          "OPENCODE_SERVER_PASSWORD",
          "OPENCODE_SERVER_PASSWORD_FILE",
          "INNOSCALE_TICKET_PUBLIC_KEY",
          "INNOSCALE_TICKET_PUBLIC_KEY_FILE",
          "INNOSCALE_SANDBOX_ID",
        );
        const said = await refusedAtStart(args, name);
        if (!said.includes("OPENCODE_SERVER_PASSWORD") || !said.includes("INNOSCALE_TICKET_PUBLIC_KEY")) {
          throw new Error(`its log does not name the two variables: ${said}`);
        }
        return "exit 64, the log names OPENCODE_SERVER_PASSWORD and INNOSCALE_TICKET_PUBLIC_KEY";
      });
      // The agent's work is writes in the workspace, and a sandbox whose workspace it cannot write to starts
      // and passes its health check all the same: so the entrypoint refuses such a workspace, and says which.
      // A volume of the host's that root owns and has put something on is stood in for by a named volume
      // made so here. One that is empty is not refused but given to the runtime user (the check above), so
      // this one holds a file.
      const rootOwned = `innoscale-opencode-smoke-${process.pid}-root-owned`;
      const inRootOwned = (command) =>
        run("docker", ["run", "--rm", "--user", "0", "--entrypoint", "sh", "--volume", `${rootOwned}:${CONTAINER_WORKSPACE}`, image, "-c", command], {
          capture: true,
        }).stdout.trim();
      run("docker", ["volume", "create", rootOwned], { capture: true });
      volumes.push(rootOwned);
      inRootOwned(`chown root:root ${CONTAINER_WORKSPACE} && chmod 755 ${CONTAINER_WORKSPACE} && echo keep > ${CONTAINER_WORKSPACE}/keep`);
      const insteadOfTheWorkspace = (args, ...extra) =>
        replacingMount(args, CONTAINER_WORKSPACE, "--volume", `${rootOwned}:${CONTAINER_WORKSPACE}`, ...extra);
      await push("startup: a workspace the user cannot write to is refused at start, and the log names it", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-readonly`;
        const args = insteadOfTheWorkspace(
          dockerRunArgs({
            image,
            port: await freePort(),
            name,
            access,
            workspace: path.join(dataDir, "readonly-workspace"),
            dataDir: path.join(dataDir, "readonly"),
            secrets,
          }),
        );
        const said = await refusedAtStart(args, name);
        if (!said.includes(`${CONTAINER_WORKSPACE} is not writable by uid 1000`)) {
          throw new Error(`its log does not say why: ${said}`);
        }
        // A directory with something in it is somebody's: the entrypoint, root as it was, left it so.
        const now = inRootOwned(`stat -c '%u:%g %a' ${CONTAINER_WORKSPACE}; ls ${CONTAINER_WORKSPACE}`).split("\n").join(" ");
        if (now !== "0:0 755 keep") throw new Error(`the volume is now ${now}`);
        return `exit 64, the log names ${CONTAINER_WORKSPACE}; the volume, of root's and with its file, is left as it was`;
      });
      await push("startup: with INNOSCALE_WORKSPACE_READ_ONLY=1 that workspace is taken, as read-only on purpose", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-readonly-ok`;
        const port = await freePort();
        run(
          "docker",
          insteadOfTheWorkspace(
            dockerRunArgs({
              image,
              port,
              name,
              access,
              workspace: path.join(dataDir, "readonly-workspace"),
              dataDir: path.join(dataDir, "readonly-ok"),
              secrets,
            }),
            "--env",
            "INNOSCALE_WORKSPACE_READ_ONLY=1",
          ),
          { capture: true },
        );
        try {
          const info = await waitUntilReady(createClient({ baseUrl: `http://127.0.0.1:${port}`, ticket: () => ticketFor("/api/info") }), {
            logs: () => logsOf(name),
            running: () => runningOf(name),
          });
          return `the server came up and reports version ${info.version}`;
        } finally {
          run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
        }
      });
      // A volume mounted under the data directory has the directories above it made by the container
      // runtime, as root's. Started as root, the entrypoint gives them to the runtime user (the clone of the
      // read-only checkout, in the thirteenth round's section, is mounted that way, and the server comes up).
      // Started as another user there is no root to, and the server would end at once after saying that it
      // is listening: refused before that instead, naming the directory.
      await push("startup: started as uid 1000 with a volume mounted under the data directory, the start is refused and names the directory, instead of the server ending after its line", async () => {
        const data = `innoscale-opencode-smoke-${process.pid}-nested-data`;
        const nested = `innoscale-opencode-smoke-${process.pid}-nested-clone`;
        for (const volume of [data, nested]) {
          run("docker", ["volume", "create", volume], { capture: true });
          volumes.push(volume);
        }
        const name = `innoscale-opencode-smoke-${process.pid}-nested-user`;
        const args = withVariables(
          withOptions(
            replacingMount(
              dockerRunArgs({ image, port: await freePort(), name, access, workspace: path.join(dataDir, "nested-workspace"), dataDir: path.join(dataDir, "nested-user"), secrets }),
              CONTAINER_DATA_DIR,
              "--volume",
              `${data}:${CONTAINER_DATA_DIR}`,
              "--volume",
              `${nested}:${WORKTREE_ROOT}/main`,
            ),
            "--user",
            "1000:1000",
          ),
          "INNOSCALE_WORKSPACE_READ_ONLY=1",
        );
        const said = await refusedAtStart(args, name);
        if (!said.includes(`${CONTAINER_DATA_DIR}/data is not writable by uid 1000, and the server writes under it`)) {
          throw new Error(`its log does not say why: ${said}`);
        }
        return `exit 64, the log names ${CONTAINER_DATA_DIR}/data`;
      });
      run("docker", ["volume", "rm", "--force", rootOwned], { capture: true, allowFailure: true });
      // How large the model behind the Relay is, in tokens, is the Broker's to state: the runtime fits each
      // prompt into the context window and caps the reply at the output limit. The server offers the model
      // with both, and the entrypoint's line says them.
      await push("startup: the context and output limits the Broker states for the Relay model are the ones the server offers", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-limits`;
        const port = await freePort();
        const args = withVariables(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "limits-workspace"),
            dataDir: path.join(dataDir, "limits"),
            secrets,
          }),
          "INNOSCALE_RELAY_CONTEXT=64000",
          "INNOSCALE_RELAY_OUTPUT=8000",
        );
        prepareMounts(args);
        run("docker", args, { capture: true });
        try {
          const stated = createClient({ baseUrl: `http://127.0.0.1:${port}`, ticket: () => ticketFor("/api/model/default") });
          await waitUntilReady(stated, { logs: () => logsOf(name), running: () => runningOf(name) });
          // For a moment after start, while the catalog loads, the route names no model or one of another
          // provider's; the Relay's is the one that stays.
          let offered;
          for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(300)) {
            offered = (await stated.request("GET", "/api/model/default")).data?.data;
            if (offered?.providerID === PROVIDER_ID) break;
          }
          if (offered?.limit?.context !== 64_000 || offered?.limit?.output !== 8_000) {
            throw new Error(`the server offers ${JSON.stringify(offered?.limit ?? offered)}`);
          }
          const line = startupLine(logsOf(name));
          if (!line.includes("context of 64000 tokens and an output limit of 8000")) {
            throw new Error(`its startup line does not say them: ${line.slice(0, 300)}`);
          }
          return "64000 context and 8000 output, in the model the server offers and in the startup line";
        } finally {
          run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
        }
      });
      await push("startup: a limit that is not a number of tokens is refused at start, and the log names the variable", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-badlimit`;
        const args = withVariables(
          dockerRunArgs({
            image,
            port: await freePort(),
            name,
            access,
            workspace: path.join(dataDir, "badlimit-workspace"),
            dataDir: path.join(dataDir, "badlimit"),
            secrets,
          }),
          "INNOSCALE_RELAY_CONTEXT=many",
        );
        const said = await refusedAtStart(args, name);
        if (!said.includes("set INNOSCALE_RELAY_CONTEXT to the Relay model's context window")) {
          throw new Error(`its log does not say why: ${said}`);
        }
        return "exit 64, the log names INNOSCALE_RELAY_CONTEXT";
      });
      // …and asked for, it runs: Agent Sandbox's health check is GET /health on port 49983, and the
      // entrypoint starts the daemon only once the server answers, so that check says ready only when
      // the runtime is. The daemon is root, as it has to be to start a command at all: that is what lets
      // AGS log into the sandbox and its SDK run commands. A command runs as root until the platform's
      // /init names a default user, and from then on only the health check answers without the token.
      // The daemon gets none of the server's credentials.
      await push("ags: with INNOSCALE_ENVD=on the sandbox daemon is root, answers /health, runs commands, and holds no credential", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-ags`;
        const port = await freePort();
        const args = withVariables(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "ags-workspace"),
            dataDir: path.join(dataDir, "ags"),
            secrets,
          }),
          "INNOSCALE_ENVD=on",
        );
        prepareMounts(args);
        run("docker", args, { capture: true });
        try {
          await waitUntilReady(createClient({ baseUrl: `http://127.0.0.1:${port}`, ticket: () => ticketFor("/api/info") }), {
            logs: () => logsOf(name),
            running: () => runningOf(name),
          });
          const health = () => inside(name, "curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:49983/health");
          let code = "";
          for (const deadline = Date.now() + 20_000; Date.now() < deadline && code !== "204"; await sleep(300)) code = health();
          if (code !== "204") throw new Error(`GET /health on port 49983 answered ${code || "nothing"}`);
          const line = startupLine(logsOf(name));
          if (!line.endsWith("envd on port 49983 once the server answers, as root")) {
            throw new Error(`the startup line does not say so: ${line.slice(0, 300)}`);
          }
          const daemon = processTable(name).find(({ comm }) => comm === "envd");
          if (!daemon || daemon.uid !== "0") throw new Error(`the daemon is ${daemon ? `uid ${daemon.uid}` : "not running"}`);
          // The daemon's environment, read now that it is up and before any command has gone through it:
          // only its own user can read it, root here, and from the first command it runs as the default
          // user on, it lets nobody read it without CAP_SYS_PTRACE, which root in a container has not
          // (measured). A process's environment does not change afterwards.
          const names = inside(
            name,
            `tr '\\0' '\\n' < /proc/${daemon.pid}/environ | cut -d= -f1 | sort`,
            "0",
          ).split("\n").filter(Boolean);
          const carried = names.filter((variable) => /^(OPENCODE_SERVER_PASSWORD|INNOSCALE_RELAY_)/.test(variable));
          if (carried.length > 0) throw new Error(`its environment names ${carried.join(", ")}`);
          if (!names.includes("PATH")) throw new Error(`its environment could not be read: ${names.join(", ") || "nothing"}`);
          // As AGS's SDK starts one, before the platform has initialised the daemon: as root.
          const before = commandThroughEnvd(name);
          if (before.ran !== "uid=0") throw new Error(`a command through the daemon ran as ${before.ran || `nothing (HTTP ${before.code})`}`);
          // What the platform does then: /init names the access token and the default user.
          const token = "smoke-access-token";
          const init = inside(
            name,
            `curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'content-type: application/json' -d '{"accessToken":"${token}","defaultUser":"opencode"}' http://127.0.0.1:49983/init`,
          );
          const refused = commandThroughEnvd(name);
          const after = commandThroughEnvd(name, { token });
          if (init !== "204" || health() !== "204" || refused.code !== "401" || after.ran !== "uid=1000") {
            throw new Error(`after /init (${init}): /health ${health()}, without the token HTTP ${refused.code}, with it ${after.ran || `HTTP ${after.code}`}`);
          }
          return `root; its environment names ${names.length} variables, none of the server password's or the Relay's; /health 204 before and after /init; a command as root before it and as uid 1000 after it with opencode the default user, refused without the token`;
        } finally {
          run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
        }
      });
      // ── What the thirteenth round of review found and closed ─────────────────────────────────────────
      // The entrypoint's document of root's, its refusals, the directories it hands over, the variables it
      // takes, and the ways round the perimeter a query or a body offered. Each check here that stands for
      // a change fails on the image of the round before (audit13-before); `pin.mjs` keeps such a tag.
      const refusedSaying = async (name, args, ...words) => {
        const said = await refusedAtStart(args, name);
        const missing = words.filter((word) => !said.includes(word));
        if (missing.length > 0) throw new Error(`its log does not say ${missing.map((word) => JSON.stringify(word)).join(" and ")}: ${said}`);
        return `exit 64, the log says ${words[0]}`;
      };
      // The agent works as the runtime user, whose configuration is its own to rewrite, and the server
      // reloads a changed file within seconds (measured). Started as root, the entrypoint keeps what must
      // not change in a document of root's under /etc/opencode, which upstream reads after the user's own.
      // Here the Broker's document is mounted at opencode.json, so the entrypoint's is under the other name.
      const entrypointsDocument = access.managedPolicies?.length ? `${MANAGED_CONFIG_DIR}/opencode.jsonc` : MANAGED_CONFIG_FILE;
      await push("config: started as root, the entrypoint keeps a document of root's that names the Relay as the one provider in use, and the runtime user cannot change it", async () => {
        const file = entrypointsDocument;
        const owner = inside(runtime.name, `stat -c '%U:%G %a' ${file}`, "0");
        if (!/^root:(opencode 640|root 644)$/.test(owner)) throw new Error(`${file} is ${owner || "not there"}`);
        const said = JSON.parse(inside(runtime.name, `jq -c '{policies: .policies, relay: .providers.innoscale.settings.baseURL, keys: (.providers.innoscale.settings | keys)}' ${file}`, "0") || "null");
        const rules = said?.policies ?? [];
        const denies = rules.some((rule) => rule.action === "provider.use" && rule.resource === "*" && rule.effect === "deny");
        const allows = rules.some((rule) => rule.action === "provider.use" && rule.resource === PROVIDER_ID && rule.effect === "allow");
        // A sandbox with no way out of its network is told the Relay's address as the link container's.
        const given = noEgress ? `http://${linkContainer(runtime.name)}:${LINK_RELAY_PORT}/v1` : access.relayUrl;
        if (!denies || !allows || said.relay !== given) throw new Error(`it says ${JSON.stringify(said).slice(0, 300)}`);
        // The document names the Relay's address and carries no credential (the fourteenth round): the key
        // is the runtime user's own document's, which upstream merges under it.
        if (JSON.stringify(said.keys) !== JSON.stringify(["baseURL"])) throw new Error(`the provider's settings in it are ${JSON.stringify(said.keys)}, a credential among them`);
        const rewritten = inside(runtime.name, `echo '{}' > ${file} && echo rewritten`);
        const removed = inside(runtime.name, `rm -f ${file} && echo removed`);
        if (rewritten === "rewritten" || removed === "removed") throw new Error(`uid 1000 ${rewritten === "rewritten" ? "rewrote" : "removed"} ${file}`);
        const line = startupLine(runtime.logs());
        if (!line.includes(`provider lockdown in ${file}, root's, and in the runtime user's own configuration, beside a document of the host's in ${MANAGED_CONFIG_FILE}`)) {
          throw new Error(`the startup line does not say so: ${line.slice(0, 400)}`);
        }
        return `${file}, ${owner}: every provider denied but the Relay's, the Relay's address as given and no credential; uid 1000 can neither rewrite nor remove it; the line names the host's document beside it`;
      });
      // The two checks below are about what the server does once it has taken a rewritten document up,
      // which it learns of from its file watcher. With the data directory mounted from this machine
      // (Docker Desktop on Windows) the watcher sees no rewrite at all (measured: renamed over, written
      // in place, copied over, removed and renamed in), and on the image of the round before both checks
      // passed with the server never the wiser. So each runs in a container of its own, the data
      // directory on a volume of Docker's own, where the change is seen at once, and each waits for
      // proof that the document was taken up: the agent the rewrite defines.
      const rewriteContainer = async (suffix, read, change = (args) => args) => {
        const volume = `innoscale-opencode-smoke-${process.pid}-rewrite-${suffix}`;
        run("docker", ["volume", "create", volume], { capture: true });
        volumes.push(volume);
        const name = `innoscale-opencode-smoke-${process.pid}-rewrite-${suffix}`;
        const port = await freePort();
        const args = change(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, `rewrite-${suffix}-workspace`),
            dataDir: path.join(dataDir, `rewrite-${suffix}`),
            secrets,
          }),
        );
        return anotherContainer(
          name,
          port,
          replacingMount(args, CONTAINER_DATA_DIR, "--volume", `${volume}:${CONTAINER_DATA_DIR}`),
          read,
        );
      };
      // The rewrite, then the proof the server took it up, then what it offers once the list has
      // settled again. Returns the models offered, the Relay's alone or an error saying which others.
      const rewrittenAndTakenUp = async (client, name) => {
        // The server lists the models first and watches the configuration after: a rewrite before the
        // list is there is seen by neither (measured).
        const before = await settledModels(client);
        if (!before.includes(`${PROVIDER_ID}/${model}`)) throw new Error(`before the rewrite the server offers ${before.join(", ").slice(0, 200) || "nothing"}`);
        const said = rewriteOwnConfiguration(name, model);
        if (said !== "rewritten") throw new Error(`the rewrite did not happen: ${said || "nothing printed"}`);
        if (!(await rewriteTakenUp(client))) {
          throw new Error(`in ${TAKEN_UP_MS / 1000} s the server did not list ${REWRITE_PROBE}, the agent the rewrite defines: it has not taken the rewritten document up, and what it offers says nothing`);
        }
        // What it offers changes a few seconds after the document is taken up.
        await sleep(5000);
        return settledModels(client);
      };
      await push("config: the agent rewriting its own configuration brings no other provider back, and a turn still goes to the Relay", async () => {
        return rewriteContainer("mounted", async ({ client, name }) => {
          const offered = await rewrittenAndTakenUp(client, name);
          const others = offered.filter((model) => !model.startsWith(`${PROVIDER_ID}/`));
          if (offered.length === 0 || others.length > 0) throw new Error(`offered after the rewrite was taken up: ${offered.join(", ").slice(0, 300)}`);
          // A turn, and where its model requests went.
          const before = relay.requests.length;
          const made = await client.request("POST", "/api/session", { location: { directory: CONTAINER_WORKSPACE } });
          const id = made.data?.data?.id;
          if (made.status !== 200 || !id) throw new Error(`POST /api/session answered ${made.status}: ${JSON.stringify(made.data).slice(0, 200)}`);
          const { end } = await turn(client, id, "hello after the rewrite");
          const sent = relay.requests.slice(before);
          if (end.type !== "session.execution.succeeded" || sent.length === 0) throw new Error(`the turn ended with ${end.type}; the Relay saw ${sent.length} request(s)`);
          return `${offered.length} model(s) offered, the Relay's alone, once the server had taken the rewritten document up (it lists the agent the rewrite defines); a turn completed, with ${sent.length} request(s) to the Relay`;
        });
      });
      await push("config: with no document of the Broker's mounted, the entrypoint's holds the Broker's policies too, which the agent's rewrite lifts as little as the provider lockdown", async () => {
        return rewriteContainer("unmounted", async ({ client, name }) => {
          const file = MANAGED_CONFIG_FILE;
          const owner = inside(name, `stat -c '%U:%G %a' ${file}`);
          if (!/^root:(opencode 640|root 644)$/.test(owner)) throw new Error(`${file} is ${owner || "not there"}`);
          const held = JSON.parse(inside(name, `jq -c '{policies, keys: (.providers.innoscale.settings | keys)}' ${file}`, "0") || "null");
          const said = held?.policies ?? [];
          if (!SMOKE_POLICIES.every((rule) => said.some((kept) => JSON.stringify(kept) === JSON.stringify(rule)))) {
            throw new Error(`the document holds ${JSON.stringify(said).slice(0, 200)}`);
          }
          // Of root's, and carrying no credential either (the fourteenth round).
          if (JSON.stringify(held.keys) !== JSON.stringify(["baseURL"])) throw new Error(`the provider's settings in it are ${JSON.stringify(held.keys)}, a credential among them`);
          const offered = await rewrittenAndTakenUp(client, name);
          const others = offered.filter((model) => !model.startsWith(`${PROVIDER_ID}/`));
          if (offered.length === 0 || others.length > 0) throw new Error(`offered after the rewrite was taken up: ${offered.join(", ").slice(0, 300)}`);
          // The command the control plane denied is denied still, with nothing asked, though the user's
          // document no longer says so.
          const made = await client.request("POST", "/api/session", { location: { directory: CONTAINER_WORKSPACE } });
          const id = made.data?.data?.id;
          if (made.status !== 200 || !id) throw new Error(`POST /api/session answered ${made.status}: ${JSON.stringify(made.data).slice(0, 200)}`);
          const { end, events } = await turn(client, id, `${TRIGGERS.shellOther} Try this one.`);
          const asks = events.filter((event) => event.type === "permission.asked").length;
          const called = events.find((event) => event.type === "session.tool.input.started" && event.payload?.name === "shell");
          const failed = events.find(
            (event) =>
              (event.type === "session.tool.failed" || event.type === "session.step.failed") && called && event.payload?.id === called.payload.id,
          );
          if (asks !== 0 || !called || !failed) {
            throw new Error(`asks ${asks}, a shell call ${called ? "streamed" : "not streamed"}, a failure ${failed ? "streamed" : "not streamed"} (${end.type}): ${events.map((event) => event.type).join(", ")}`);
          }
          return `${file} holds the Broker's rules and the lockdown, and no credential; after the rewrite was taken up ${offered.length} model(s), the Relay's alone, and the denied command is denied with nothing asked`;
        }, (args) => replacingMount(args, MANAGED_CONFIG_FILE));
      });
      // A document of the host's at opencode.jsonc is read by upstream after every other, the entrypoint's
      // included, which then goes under opencode.json: what it says of providers and sharing is the last
      // word. The start says so, in a warning and in its line, where whoever reads the log can see it.
      await push("config: a document of the host's mounted at opencode.jsonc outranks the entrypoint's, and the start says so in a warning and in its line", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-outranked`;
        const port = await freePort();
        const document = managedConfigFile(dataDir, access);
        if (!document) throw new Error("this run mounts no document of the Broker's to move to the other name");
        const args = replacingMount(
          dockerRunArgs({ image, port, name, access, workspace: path.join(dataDir, "outranked-workspace"), dataDir: path.join(dataDir, "outranked"), secrets }),
          MANAGED_CONFIG_FILE,
          "--volume",
          `${document}:${MANAGED_CONFIG_DIR}/opencode.jsonc:ro`,
        );
        return anotherContainer(name, port, args, async () => {
          const log = logsOf(name);
          const line = startupLine(log);
          const warning = log.split("\n").find((text) => text.includes("warning: a document of the host's is mounted at"));
          const said = `provider lockdown in ${MANAGED_CONFIG_FILE}, root's, and in the runtime user's own configuration, beside a document of the host's in ${MANAGED_CONFIG_DIR}/opencode.jsonc, which outranks both`;
          if (!line.includes(said) || !warning) {
            throw new Error(`the startup line says ${JSON.stringify(line.slice(line.indexOf("provider lockdown")))}; the warning: ${warning ?? "none"}`);
          }
          const owner = inside(name, `stat -c '%U:%G %a' ${MANAGED_CONFIG_FILE}`);
          if (!/^root:(opencode 640|root 644)$/.test(owner)) throw new Error(`${MANAGED_CONFIG_FILE} is ${owner || "not there"}`);
          // Under the other name, and carrying no credential (the fourteenth round).
          const keys = JSON.parse(inside(name, `jq -c '.providers.innoscale.settings | keys' ${MANAGED_CONFIG_FILE}`, "0") || "null");
          if (JSON.stringify(keys) !== JSON.stringify(["baseURL"])) throw new Error(`the provider's settings in it are ${JSON.stringify(keys)}, a credential among them`);
          return `the entrypoint's under ${MANAGED_CONFIG_FILE} (${owner}), with no credential; the line names the host's document at opencode.jsonc and says it outranks both; a warning says the same`;
        });
      });
      // The Relay key, a password file, the launch command's arguments, the Relay's address and the rules:
      // each malformed is refused before the server starts, and the log names it.
      await push("startup: an empty Relay key is refused at start, and the log names the variable", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-emptykey`;
        const args = withVariables(
          withoutVariables(
            dockerRunArgs({ image, port: await freePort(), name, access, workspace: path.join(dataDir, "emptykey-workspace"), dataDir: path.join(dataDir, "emptykey"), secrets }),
            "INNOSCALE_RELAY_API_KEY",
            "INNOSCALE_RELAY_API_KEY_FILE",
          ),
          "INNOSCALE_RELAY_API_KEY=",
        );
        return refusedSaying(name, args, "set INNOSCALE_RELAY_API_KEY", "it is empty");
      });
      await push("startup: a credential file that is not there to read is refused at start, and the log names it", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-nofile`;
        const args = withVariables(
          withoutVariables(
            dockerRunArgs({ image, port: await freePort(), name, access, workspace: path.join(dataDir, "nofile-workspace"), dataDir: path.join(dataDir, "nofile"), secrets }),
            "OPENCODE_SERVER_PASSWORD",
            "OPENCODE_SERVER_PASSWORD_FILE",
          ),
          `OPENCODE_SERVER_PASSWORD_FILE=${SECRETS_DIR}/not-there`,
        );
        return refusedSaying(name, args, `cannot read ${SECRETS_DIR}/not-there, which OPENCODE_SERVER_PASSWORD_FILE names`);
      });
      await push("startup: arguments appended to the launch command are refused, and the log says the entrypoint takes none", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-arguments`;
        const args = dockerRunArgs({ image, port: await freePort(), name, access, workspace: path.join(dataDir, "arguments-workspace"), dataDir: path.join(dataDir, "arguments"), secrets });
        return refusedSaying(name, [...args, "--extra", "argument"], "this entrypoint takes no arguments", "--extra argument");
      });
      await push("startup: a Relay address without a scheme is refused at start, and the log names the variable", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-noscheme`;
        const args = withVariables(
          withoutVariables(
            dockerRunArgs({ image, port: await freePort(), name, access, workspace: path.join(dataDir, "noscheme-workspace"), dataDir: path.join(dataDir, "noscheme"), secrets }),
            "INNOSCALE_RELAY_BASE_URL",
          ),
          "INNOSCALE_RELAY_BASE_URL=relay.invalid/v1",
        );
        return refusedSaying(name, args, "set INNOSCALE_RELAY_BASE_URL to an http:// or https:// URL");
      });
      await push("startup: rules that are not an array of { action, resource, effect } are refused at start, and the log names the variable", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-badrules`;
        const args = withVariables(
          withoutVariables(
            dockerRunArgs({ image, port: await freePort(), name, access, workspace: path.join(dataDir, "badrules-workspace"), dataDir: path.join(dataDir, "badrules"), secrets }),
            "INNOSCALE_POLICIES",
          ),
          'INNOSCALE_POLICIES=[{"action":"shell"}]',
        );
        return refusedSaying(name, args, "set INNOSCALE_POLICIES to a JSON array of { action, resource, effect } rules");
      });
      await push("startup: a ticket key in PEM of another kind than Ed25519 is refused at start, as one in base64url is", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-ecpem`;
        const other = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
        const args = dockerRunArgs({
          image,
          port: await freePort(),
          name,
          access: { ...access, ticket: { ...access.ticket, publicKey: other } },
          workspace: path.join(dataDir, "ecpem-workspace"),
          dataDir: path.join(dataDir, "ecpem"),
          secrets,
        });
        return refusedSaying(name, args, "INNOSCALE_TICKET_PUBLIC_KEY must be an Ed25519 public key");
      });
      // The key as PEM, as a Broker may keep it, in a file with the line endings of Windows. (Until the
      // fourteenth round this check never ran: it waited for the run's own key to be a PEM, which the issuer
      // here never gives, and it wrote the file into the first runtime's secrets, which this container
      // is not given.)
      if (secrets === "files") {
        await push("startup: a ticket key in PEM with Windows line endings is taken: a ticket signed by it is admitted", async () => {
          const name = `innoscale-opencode-smoke-${process.pid}-crlfkey`;
          const port = await freePort();
          const pem = crypto.createPublicKey(issuer.privateKey).export({ type: "spki", format: "pem" }).toString().trimEnd();
          const args = dockerRunArgs({
            image,
            port,
            name,
            access: { ...access, ticket: { ...access.ticket, publicKey: pem } },
            workspace: path.join(dataDir, "crlfkey-workspace"),
            dataDir: path.join(dataDir, "crlfkey"),
            secrets,
          });
          // The file the Broker mounted the key as: this container's own, under its data directory.
          const file = path.join(dataDir, "crlfkey", "secrets", "INNOSCALE_TICKET_PUBLIC_KEY");
          fs.writeFileSync(file, `${pem.replaceAll("\n", "\r\n")}\r\n`);
          prepareMounts(args);
          run("docker", args, { capture: true });
          try {
            const asked = createClient({ baseUrl: `http://127.0.0.1:${port}`, ticket: () => ticketFor("/api/info") });
            await waitUntilReady(asked, { logs: () => logsOf(name), running: () => runningOf(name) });
            // That the container was given the file as written, with a CR at each end of line.
            const returns = inside(name, `tr -cd '\\r' < ${SECRETS_DIR}/INNOSCALE_TICKET_PUBLIC_KEY | wc -c`);
            if (!/^[1-9][0-9]*$/.test(returns)) throw new Error(`the key as the container sees it holds ${returns || "no"} CR(s)`);
            const line = startupLine(logsOf(name));
            if (!line.includes("tickets accepted")) throw new Error(`the startup line does not say so: ${line.slice(0, 300)}`);
            const status = (await asked.request("GET", "/api/info")).status;
            if (status !== 200) throw new Error(`/api/info with a ticket signed by the key answered ${status}`);
            return `the PEM with a CR at each end of line; ready, and a ticket signed by the key is admitted`;
          } finally {
            run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
          }
        });
      }
      // The two directories the server works in, handed to the runtime user: the data directory alone, and
      // the data directory inside the workspace, where making it would leave the workspace no longer empty.
      await push("startup: started as root with an empty volume of root's where the data directory is, it is made the runtime user's and the sandbox runs", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-datavolume`;
        const port = await freePort();
        const args = replacingMount(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "datavolume-workspace"),
            dataDir: path.join(dataDir, "datavolume"),
            secrets,
          }),
          CONTAINER_DATA_DIR,
          "--tmpfs",
          `${CONTAINER_DATA_DIR}:mode=0755`,
        );
        return anotherContainer(name, port, args, async ({ client }) => {
          const owner = inside(name, `stat -c '%u:%g %a' ${CONTAINER_DATA_DIR}`);
          if (owner !== "1000:1000 755") throw new Error(`the data directory is ${owner || "not there"}`);
          return `${owner}, and the server answers version ${(await client.request("GET", "/api/info")).data?.version}`;
        });
      });
      await push("startup: the data directory inside the workspace, both are made the runtime user's", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-nested`;
        const port = await freePort();
        const args = withVariables(
          replacingMount(
            dockerRunArgs({
              image,
              port,
              name,
              access,
              workspace: path.join(dataDir, "nested-workspace"),
              dataDir: path.join(dataDir, "nested"),
              secrets,
            }),
            CONTAINER_WORKSPACE,
            "--tmpfs",
            `${CONTAINER_WORKSPACE}:mode=0755`,
          ),
          `INNOSCALE_DATA_DIR=${CONTAINER_WORKSPACE}/.opencode`,
        );
        return anotherContainer(name, port, args, async () => {
          const owners = inside(name, `stat -c '%u:%g %a' ${CONTAINER_WORKSPACE} ${CONTAINER_WORKSPACE}/.opencode`).split("\n").join(", ");
          if (owners !== "1000:1000 755, 1000:1000 755") throw new Error(`the workspace and the data directory are ${owners || "not there"}`);
          return `the workspace and the data directory in it: ${owners}`;
        });
      });
      if (!noEgress) {
        await push("startup: PORT, INNOSCALE_HOSTNAME and INNOSCALE_CORS_ORIGINS as the Broker sets them: another port, any IPv6 address, two origins", async () => {
          const name = `innoscale-opencode-smoke-${process.pid}-ports`;
          const port = await freePort();
          const args = withVariables(
            replacingPublish(
              dockerRunArgs({
                image,
                port,
                name,
                access,
                workspace: path.join(dataDir, "ports-workspace"),
                dataDir: path.join(dataDir, "ports"),
                secrets,
              }),
              port,
              5096,
            ),
            "PORT=5096",
            "INNOSCALE_HOSTNAME=::",
            "INNOSCALE_CORS_ORIGINS=https://app.example, https://other.example",
          );
          return anotherContainer(name, port, args, async () => {
            const line = startupLine(logsOf(name));
            if (!line.includes("listening on [::]:5096") || !line.includes("CORS origins 2")) throw new Error(`the startup line does not say so: ${line.slice(0, 400)}`);
            const allowed = async (origin) => {
              const response = await fetch(`http://127.0.0.1:${port}/api/info`, {
                method: "OPTIONS",
                headers: { origin, "access-control-request-method": "GET" },
                signal: AbortSignal.timeout(10_000),
              });
              return response.headers.get("access-control-allow-origin");
            };
            const answers = [await allowed("https://app.example"), await allowed("https://other.example"), await allowed("https://elsewhere.example")];
            if (answers[0] !== "https://app.example" || answers[1] !== "https://other.example" || answers[2] !== null) {
              throw new Error(`the preflights answered ${JSON.stringify(answers)}`);
            }
            // The runtime of this run, started with none of the three: the same request from the same origin is allowed nothing.
            const plain = await fetch(`${runtime.baseUrl}/api/info`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "GET" } });
            if (plain.headers.get("access-control-allow-origin") !== null) throw new Error(`without the variable the origin is allowed ${plain.headers.get("access-control-allow-origin")}`);
            return `listening on [::]:5096; app.example and other.example allowed, elsewhere not; nothing allowed without the variable`;
          });
        });
      }
      await push("startup: the git identity the Broker names is the one a commit is made under", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-identity`;
        const port = await freePort();
        const args = withVariables(
          dockerRunArgs({ image, port, name, access, workspace: path.join(dataDir, "identity-workspace"), dataDir: path.join(dataDir, "identity"), secrets }),
          "INNOSCALE_GIT_USER_NAME=Smoke Sandbox",
          "INNOSCALE_GIT_USER_EMAIL=smoke-sandbox@innoscale.invalid",
        );
        return anotherContainer(name, port, args, async () => {
          const author = inside(name, `rm -rf /tmp/innoscale-smoke-identity && git init -q /tmp/innoscale-smoke-identity && cd /tmp/innoscale-smoke-identity && git commit --allow-empty -m smoke --quiet && git log -1 --format='%an <%ae>'`);
          if (author !== "Smoke Sandbox <smoke-sandbox@innoscale.invalid>") throw new Error(`the author is ${JSON.stringify(author)}`);
          return author;
        });
      });
      // A configuration of the project inside the workspace could add a provider or relax a permission, and
      // the entrypoint turns the loading of it off (OPENCODE_CONFIG_PROJECT_DISABLE=1).
      await push("config: a project configuration inside the workspace is not loaded", async () => {
        const planted = path.join(dataDir, "project-workspace");
        await commitWorkspace(planted);
        const put = (file, text) => {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, text);
        };
        put(
          path.join(planted, "opencode.json"),
          JSON.stringify({
            // No model named: it is to be listed past the entrypoint too, where no Relay is configured.
            agents: { "smoke-never-agent": { description: "smoke probe", mode: "subagent" } },
            // The key is `mcp` in this pin (`mcpServers`, which earlier rounds planted, names nothing).
            mcp: { "smoke-never-mcp": { type: "local", command: ["/bin/true"], enabled: true } },
          }),
        );
        put(path.join(planted, ".opencode", "skills", "smoke-never-skill", "SKILL.md"), "# smoke probe\n");
        put(path.join(planted, ".opencode", "commands", "smoke-never.md"), "---\ndescription: smoke probe\n---\necho probe\n");
        const routes = ["/api/agent", "/api/mcp", "/api/skill", "/api/command"];
        const names = async (client, route) => {
          const answer = await client.request("GET", route);
          return answer.status === 200 ? (answer.data?.data ?? []).map((entry) => entry.name ?? entry.id ?? JSON.stringify(entry)) : [`HTTP ${answer.status}`];
        };
        const brokenIn = (lists) => lists.flat().filter((entry) => String(entry).startsWith("HTTP "));
        // The same workspace, the server started past the entrypoint, which is what turns the loading of a
        // configuration of the project off: each of the four is listed then, or its absence through the
        // entrypoint would prove nothing. The image's own data directory serves, and no Relay is
        // configured, so the model list is the catalog's.
        const pastName = `innoscale-opencode-smoke-${process.pid}-project-past`;
        const pastPort = await freePort();
        const pastPassword = "smoke-past-the-entrypoint";
        // How long after the control's server answered its lists named all four: the ones below wait for it.
        let takenUpIn = 0;
        try {
          prepareMounts(["--volume", `${path.resolve(planted)}:${CONTAINER_WORKSPACE}`]);
          run(
            "docker",
            [
              "run",
              "--detach",
              "--name",
              pastName,
              "--user",
              "1000:1000",
              "--publish",
              `127.0.0.1:${pastPort}:${DEFAULT_PORT}`,
              "--volume",
              `${path.resolve(planted)}:${CONTAINER_WORKSPACE}`,
              "--workdir",
              CONTAINER_WORKSPACE,
              "--env",
              `OPENCODE_SERVER_PASSWORD=${pastPassword}`,
              "--entrypoint",
              "opencode",
              image,
              "serve",
              "--hostname",
              "0.0.0.0",
              "--port",
              String(DEFAULT_PORT),
            ],
            { capture: true },
          );
          const past = createClient({ baseUrl: `http://127.0.0.1:${pastPort}`, password: pastPassword });
          await waitUntilReady(past, { logs: () => logsOf(pastName), running: () => runningOf(pastName) });
          // The project's configuration is taken up a moment after the server answers: in ten starts by hand
          // none of the four was listed when /api/info first answered, and all four were a second later. The
          // lists are read again until all four are there (one run in about twenty-five read them once, too
          // early, and failed its control).
          const readyAt = Date.now();
          let lists = [];
          for (const deadline = readyAt + 30_000; Date.now() < deadline; await sleep(300)) {
            lists = await Promise.all(routes.map((route) => names(past, route)));
            if (brokenIn(lists).length === 0 && routes.every((route, index) => lists[index].some((entry) => String(entry).includes("smoke-never")))) {
              break;
            }
          }
          takenUpIn = Date.now() - readyAt;
          const broken = brokenIn(lists);
          if (broken.length > 0) throw new Error(`past the entrypoint a list did not answer: ${broken.join(", ")}`);
          const unlisted = routes.filter((route, index) => !lists[index].some((entry) => String(entry).includes("smoke-never")));
          if (unlisted.length > 0) {
            throw new Error(
              `started past the entrypoint, the workspace's configuration is in none of ${unlisted.join(", ")} in ${takenUpIn} ms (${lists.map((list, index) => `${routes[index]}: ${list.join(", ") || "nothing"}`).join("; ")}): its absence through the entrypoint would prove nothing`,
            );
          }
        } finally {
          run("docker", ["rm", "--force", pastName], { capture: true, allowFailure: true });
        }
        const name = `innoscale-opencode-smoke-${process.pid}-project`;
        const port = await freePort();
        const args = dockerRunArgs({ image, port, name, access, workspace: planted, dataDir: path.join(dataDir, "project"), secrets });
        return anotherContainer(name, port, args, async ({ client }) => {
          // Read no earlier than the control's lists came up, and then some: read at once, they are empty on
          // any image.
          await settledModels(client);
          await sleep(Math.max(3000, 2 * takenUpIn));
          const lists = await Promise.all(routes.map((route) => names(client, route)));
          const broken = brokenIn(lists);
          if (broken.length > 0) throw new Error(`a list did not answer: ${broken.join(", ")}`);
          const found = lists.flat().filter((entry) => String(entry).includes("smoke-never"));
          if (found.length > 0) throw new Error(`loaded from the workspace: ${found.join(", ")}`);
          return `an agent, an MCP server, a skill and a command planted in the workspace are in none of the four lists, read ${Math.round(Math.max(3000, 2 * takenUpIn) / 1000)} s after the models settled; started past the entrypoint with the same workspace, all four are listed ${takenUpIn} ms after it answered`;
        });
      });
      await push("models: a session started on a model of another provider fails its turn, and no request leaves the sandbox for it", async () => {
        const before = relay.requests.length;
        const made = await call("POST", "/api/session", { model: { providerID: "opencode", id: "seaglass-alpha-free" } });
        const id = made.status === 200 ? JSON.parse(made.text).data?.id : undefined;
        if (!id) throw new Error(`POST /api/session on another provider's model answered ${made.status}: ${made.text.slice(0, 200)}`);
        const { end } = await turn(admitted(), id, "hello to a model the Relay does not serve");
        if (end.type !== "session.execution.failed" || !JSON.stringify(end.envelope).includes("provider.no-route")) {
          throw new Error(`the turn ended with ${end.type}: ${JSON.stringify(end.envelope).slice(0, 300)}`);
        }
        if (relay.requests.length !== before) throw new Error(`${relay.requests.length - before} request(s) reached the Relay for it`);
        return "the turn fails with provider.no-route; the Relay is asked nothing";
      });
      // A session saved outside the workspace, by a runtime without the fence, is not there on the routes
      // that name a session in a query or in a body either: artifacts, automations and the statistics. The
      // image names the workspace in its environment, which puts the fence up in a raw run too; a server
      // started without the variable has none, as the patch reads it.
      await push("perimeter: a session saved outside the workspace names no location in a query or in a body, no automation and no statistic", async () => {
        const before = path.join(dataDir, "before");
        const outsideHost = path.join(before, "outside");
        const rawName = `innoscale-opencode-smoke-${process.pid}-before`;
        const rawPort = await freePort();
        const oldPassword = "smoke-before-the-fence";
        fs.mkdirSync(outsideHost, { recursive: true });
        fs.chmodSync(outsideHost, 0o777);
        const xdg = ["DATA", "CONFIG", "CACHE", "STATE"].flatMap((name) => ["--env", `XDG_${name}_HOME=${CONTAINER_DATA_DIR}/${name.toLowerCase()}`]);
        const rawArgs = [
          "run",
          "--rm",
          "--detach",
          "--name",
          rawName,
          "--user",
          "1000:1000",
          "--publish",
          `127.0.0.1:${rawPort}:${DEFAULT_PORT}`,
          "--volume",
          `${path.resolve(path.join(before, "container-data"))}:${CONTAINER_DATA_DIR}`,
          "--volume",
          `${path.resolve(outsideHost)}:/home/opencode/outside`,
          ...xdg,
          "--env",
          "INNOSCALE_WORKSPACE_DIR=",
          "--env",
          `OPENCODE_SERVER_PASSWORD=${oldPassword}`,
          "--entrypoint",
          "sh",
          image,
          "-c",
          `mkdir -p ${CONTAINER_DATA_DIR}/data ${CONTAINER_CONFIG_DIR} ${CONTAINER_DATA_DIR}/cache ${CONTAINER_DATA_DIR}/state; exec opencode serve --hostname 0.0.0.0 --port ${DEFAULT_PORT}`,
        ];
        prepareMounts(rawArgs);
        run("docker", rawArgs, { capture: true });
        let outside;
        let automation;
        try {
          const old = createClient({ baseUrl: `http://127.0.0.1:${rawPort}`, password: oldPassword });
          await waitUntilReady(old, { logs: () => logsOf(rawName) });
          const made = await old.request("POST", "/api/session", { location: { directory: "/home/opencode/outside" } });
          outside = made.status === 200 ? made.data?.data?.id : undefined;
          if (!outside) throw new Error(`without the fence, POST /api/session answered ${made.status}: ${JSON.stringify(made.data).slice(0, 200)}`);
          await old.request("POST", `/api/session/${outside}/prompt`, { text: "a message saved outside the workspace" });
          const saved = await old.request("POST", "/api/experimental/automation", {
            sessionID: outside,
            name: "before",
            trigger: { type: "every", every: "1 hour" },
            action: { type: "prompt", prompt: "hello" },
          });
          automation = saved.status === 200 ? saved.data?.data?.id : undefined;
          if (!automation) throw new Error(`without the fence, an automation for it answered ${saved.status}: ${JSON.stringify(saved.data).slice(0, 200)}`);
        } finally {
          run("docker", ["rm", "--force", rawName], { capture: true, allowFailure: true });
        }
        const name = `innoscale-opencode-smoke-${process.pid}-fenced`;
        const port = await freePort();
        const args = withOptions(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "fenced-workspace"),
            dataDir: before,
            secrets,
          }),
          "--volume",
          `${path.resolve(outsideHost)}:/home/opencode/outside`,
        );
        return anotherContainer(name, port, args, async ({ client, baseUrl }) => {
          const ask = async (method, route, body) => {
            const response = await fetch(baseUrl + route, {
              method,
              headers: { authorization: `Bearer ${ticketFor(route)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
              body: body === undefined ? undefined : JSON.stringify(body),
              signal: AbortSignal.timeout(30_000),
            });
            return { status: response.status, text: await response.text() };
          };
          const problems = [];
          const byId = await ask("GET", `/api/session/${outside}`);
          if (byId.status !== 404 || !/LocationNotFoundError/.test(byId.text)) problems.push(`the session by id answered ${byId.status}: ${byId.text.slice(0, 160)}`);
          const artifacts = await ask("GET", `/api/experimental/artifacts?sessionID=${outside}`);
          if (artifacts.status !== 404 || !/LocationNotFoundError/.test(artifacts.text)) problems.push(`its artifacts answered ${artifacts.status}: ${artifacts.text.slice(0, 160)}`);
          const listed = await ask("GET", "/api/experimental/automation");
          const listedNames = listed.status === 200 ? JSON.parse(listed.text).data.map((info) => info.name) : [`HTTP ${listed.status}`];
          if (listedNames.includes("before")) problems.push(`the automation saved for it is listed: ${listedNames.join(", ")}`);
          for (const [method, suffix] of [["GET", ""], ["POST", "/pause"], ["DELETE", ""]]) {
            const answer = await ask(method, `/api/experimental/automation/${automation}${suffix}`);
            if (answer.status !== 404 || !/AutomationNotFoundError/.test(answer.text)) problems.push(`${method} the saved automation answered ${answer.status}: ${answer.text.slice(0, 120)}`);
          }
          const trigger = { type: "every", every: "1 hour" };
          const again = await ask("POST", "/api/experimental/automation", { sessionID: outside, name: "again", trigger, action: { type: "prompt", prompt: "hello" } });
          if (again.status !== 404 || !/SessionNotFoundError/.test(again.text)) problems.push(`an automation for it answered ${again.status}: ${again.text.slice(0, 160)}`);
          // A session inside, and one prompt through the Relay: what the statistics are to count.
          const made = await ask("POST", "/api/session", { location: { directory: CONTAINER_WORKSPACE } });
          const inside = made.status === 200 ? JSON.parse(made.text).data.id : undefined;
          if (!inside) throw new Error(`POST /api/session in the workspace answered ${made.status}: ${made.text.slice(0, 200)}`);
          const elsewhere = await ask("POST", "/api/experimental/automation", { directory: "/home/opencode/outside", name: "elsewhere", trigger, action: { type: "prompt", prompt: "hello", to: { session: inside } } });
          if (elsewhere.status !== 400 || !/Directory does not exist/.test(elsewhere.text)) problems.push(`an automation for the directory outside answered ${elsewhere.status}: ${elsewhere.text.slice(0, 160)}`);
          const nowhere = await ask("POST", "/api/experimental/automation", { name: "nowhere", trigger, action: { type: "prompt", prompt: "hello", to: { session: inside } } });
          if (nowhere.status !== 400 || !/Name a session or a directory/.test(nowhere.text)) problems.push(`an automation naming neither answered ${nowhere.status}: ${nowhere.text.slice(0, 160)}`);
          const { end } = await turn(client, inside, "hello inside the workspace");
          if (end.type !== "session.execution.succeeded") throw new Error(`the turn inside ended with ${end.type}`);
          const stats = await ask("GET", "/api/experimental/session/stats");
          const prompts = stats.status === 200 ? JSON.parse(stats.text).data?.prompts : undefined;
          if (prompts !== 1) problems.push(`the statistics count ${prompts} prompt(s) for the one made inside (${stats.status})`);
          if (problems.length > 0) throw new Error(problems.join("; "));
          return "by id, in the artifacts query and in an automation's body: 404, as one that never was; the saved automation is neither listed nor managed; the statistics count the prompt made inside alone";
        });
      });
      await push("perimeter: a directory of the workspace that is gone lists its session still; one gone and replaced by a link out of the workspace, none", async () => {
        const pruned = `${CONTAINER_WORKSPACE}/pruned`;
        inside(runtime.name, `rm -rf ${pruned} && mkdir -p ${pruned}`);
        const made = await call("POST", "/api/session", { location: { directory: pruned } });
        const id = made.status === 200 ? JSON.parse(made.text).data?.id : undefined;
        if (!id) throw new Error(`POST /api/session at ${pruned} answered ${made.status}: ${made.text.slice(0, 200)}`);
        const listed = async () => {
          const answer = await call("GET", `/api/session?location%5Bdirectory%5D=${encodeURIComponent(CONTAINER_WORKSPACE)}`);
          return answer.status === 200 ? JSON.parse(answer.text).data.map((info) => info.id) : [`HTTP ${answer.status}`];
        };
        const whileThere = await listed();
        if (!whileThere.includes(id)) throw new Error(`the session at ${pruned} is not listed under the workspace while its directory is there: ${whileThere.join(", ").slice(0, 200)}`);
        inside(runtime.name, `rm -rf ${pruned}`);
        const gone = await listed();
        if (!gone.includes(id)) throw new Error(`the session is not listed once its directory is gone: ${gone.join(", ").slice(0, 200)}`);
        inside(runtime.name, `ln -sfn /etc ${pruned}`);
        const linked = await listed();
        const read = await call("GET", `/api/session/${id}`);
        if (linked.includes(id) || read.status !== 404) throw new Error(`with a link to /etc in its place: listed ${linked.includes(id)}, by id ${read.status}`);
        inside(runtime.name, `rm -f ${pruned}`);
        return "listed while its directory is there and once it is gone; with a link out of the workspace in its place, neither listed (nor read: 404)";
      });
      await push("address: /api/info names no address before the runtime is ready, any more than after", async () => {
        const headers = { authorization: password === undefined ? `Bearer ${ticketFor("/api/info")}` : basicAuth(password) };
        let last;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const name = `innoscale-opencode-smoke-${process.pid}-starting-${attempt}`;
          const port = await freePort();
          const args = dockerRunArgs({ image, port, name, access, workspace: path.join(dataDir, "starting-workspace"), dataDir: path.join(dataDir, "starting"), secrets });
          last = await answersUntilReady(args, name, port, headers);
          if (last.some((answer) => answer.status !== 200)) break;
        }
        const before = last.filter((answer) => answer.status !== 200);
        if (!last.at(-1) || last.at(-1).status !== 200) throw new Error(`the runtime did not come up: ${JSON.stringify(last.map((answer) => answer.status))}`);
        if (before.length === 0) throw new Error("in three starts it was never asked before it was ready");
        const named = before.filter((answer) => {
          try {
            return JSON.stringify(JSON.parse(answer.text).urls) !== "[]";
          } catch {
            return true;
          }
        });
        if (named.length > 0) throw new Error(`${named.length} of ${before.length} answer(s) before ready name an address: ${named[0].text.slice(0, 200)}`);
        return `${before.length} answer(s) before ready (${[...new Set(before.map((answer) => answer.status))].join(", ")}), each with no address`;
      });
      // A checkout mounted read-only: the server starts with INNOSCALE_WORKSPACE_READ_ONLY=1 and takes
      // sessions and prompts there, but git cannot make a worktree of a repository it cannot write into.
      // The way to worktree sessions is a writable clone of it under the data directory's worktree root,
      // which the perimeter admits. A volume mounted there has the directories above it made by the
      // container runtime, as root's: without the entrypoint's giving them to the runtime user the server
      // could not so much as make its log directory, and would end at once after saying it is listening.
      // Upstream gives a clone the project id of the checkout and keeps the first directory resolved for
      // that project as its canonical one (packages/core/src/project.ts, persist), so a worktree request
      // that names the project alone is made from the read-only checkout, and refused, for as long as a
      // session there was resolved first: the clone is then named as the request's source (`from`), or
      // is resolved before the checkout is. Both are measured here, each in a container of its own.
      const at = `${WORKTREE_ROOT}/main`;
      const readOnlyClone = async (suffix) => {
        const repository = path.join(dataDir, `ro-repository-${suffix}`);
        const clone = path.join(dataDir, `ro-clone-${suffix}`);
        await commitWorkspace(repository);
        run("git", ["clone", "--quiet", repository, clone], { capture: true });
        fs.chmodSync(clone, 0o777);
        const name = `innoscale-opencode-smoke-${process.pid}-readonly-clone-${suffix}`;
        const port = await freePort();
        const args = withVariables(
          withOptions(
            replacingMount(
              dockerRunArgs({ image, port, name, access, workspace: repository, dataDir: path.join(dataDir, `readonly-clone-${suffix}`), secrets }),
              CONTAINER_WORKSPACE,
              "--volume",
              `${path.resolve(repository)}:${CONTAINER_WORKSPACE}:ro`,
            ),
            "--volume",
            `${path.resolve(clone)}:${at}`,
          ),
          "INNOSCALE_WORKSPACE_READ_ONLY=1",
        );
        return { name, port, args };
      };
      // A turn in a worktree made by `of`, and a file written there as uid 1000.
      const inWorktreeOf = async (name, client, of, source) => {
        const directory = of.data?.directory;
        if (of.status !== 200 || !String(directory).startsWith(WORKTREE_ROOT)) {
          throw new Error(`a worktree of the clone, ${source}, answered ${of.status}: ${JSON.stringify(of.data).slice(0, 200)}`);
        }
        const inTree = await client.request("POST", "/api/session", { location: { directory } });
        if (inTree.status !== 200 || !inTree.data?.data?.id) throw new Error(`a session in the worktree ${directory} answered ${inTree.status}: ${JSON.stringify(inTree.data).slice(0, 200)}`);
        const { end } = await turn(client, inTree.data.data.id, "hello from a worktree of the clone");
        if (end.type !== "session.execution.succeeded") throw new Error(`the turn in the worktree ended with ${end.type}`);
        const written = inside(name, `echo written > ${directory}/written.txt && echo yes`);
        if (written !== "yes") throw new Error(`uid 1000 cannot write in the worktree: ${written}`);
        return directory;
      };
      await push("startup: with INNOSCALE_WORKSPACE_READ_ONLY=1 the read-only workspace is for reading, and worktrees are made of a writable clone of it under the data directory's worktree root", async () => {
        // The clone resolved first: the project's canonical directory is the clone, and the worktree
        // request the App makes, naming the project alone, works from then on.
        const first = await readOnlyClone("first");
        const cloneFirst = await anotherContainer(first.name, first.port, first.args, async ({ client }) => {
          const made = await client.request("POST", "/api/session", { location: { directory: at } });
          const projectID = made.data?.data?.projectID;
          if (made.status !== 200 || !projectID) throw new Error(`a session at the clone answered ${made.status}: ${JSON.stringify(made.data).slice(0, 200)}`);
          const alone = await client.request("POST", "/api/worktree", { projectID });
          const directory = await inWorktreeOf(first.name, client, alone, "the project named alone");
          const here = await client.request("POST", "/api/session", { location: { directory: CONTAINER_WORKSPACE } });
          const later = await client.request("POST", "/api/worktree", { projectID: here.data?.data?.projectID });
          if (here.status !== 200 || later.status !== 200 || !String(later.data?.directory).startsWith(WORKTREE_ROOT)) {
            throw new Error(`after the clone, a session at the read-only checkout answered ${here.status} and a worktree of its project ${later.status}: ${JSON.stringify(later.data).slice(0, 200)}`);
          }
          return directory;
        });
        // The read-only checkout resolved first: it is the project's canonical directory for good, and
        // the clone is named as the source of a worktree.
        const after = await readOnlyClone("after");
        const named = await anotherContainer(after.name, after.port, after.args, async ({ client }) => {
          const here = await client.request("POST", "/api/session", { location: { directory: CONTAINER_WORKSPACE } });
          const projectID = here.data?.data?.projectID;
          const ofCheckout = await client.request("POST", "/api/worktree", { projectID });
          if (here.status !== 200 || ofCheckout.status !== 400 || !/WorktreeError/.test(ofCheckout.text)) {
            throw new Error(`a session at the read-only checkout answered ${here.status}, a worktree of it ${ofCheckout.status}: ${JSON.stringify(ofCheckout.data).slice(0, 200)}`);
          }
          // What a read-only checkout is for: a session there converses all the same.
          const { end } = await turn(client, here.data.data.id, "hello from the read-only checkout");
          if (end.type !== "session.execution.succeeded") throw new Error(`the turn at the read-only checkout ended with ${end.type}`);
          const made = await client.request("POST", "/api/session", { location: { directory: at } });
          if (made.status !== 200 || made.data?.data?.projectID !== projectID) throw new Error(`a session at the clone answered ${made.status}, of project ${made.data?.data?.projectID}, where the checkout's is ${projectID}: ${JSON.stringify(made.data).slice(0, 200)}`);
          const alone = await client.request("POST", "/api/worktree", { projectID });
          if (alone.status !== 400 || !/WorktreeError/.test(alone.text)) throw new Error(`a worktree request naming the project alone answered ${alone.status}, the read-only checkout being its canonical directory: ${JSON.stringify(alone.data).slice(0, 200)}`);
          const named = await client.request("POST", "/api/worktree", { projectID, from: at });
          return inWorktreeOf(after.name, client, named, "the clone named as the source");
        });
        return `the clone resolved first: a worktree with the project named alone, ${cloneFirst}, a turn completed in it, and a worktree of the read-only checkout's session made from the clone as well; the checkout resolved first: a worktree of it refused, the project named alone refused too (the checkout stays the project's canonical directory), the clone named as the source: ${named}, a turn completed in it; uid 1000 writes in both`;
      });

      // ── What the fourteenth round of review found and closed ─────────────────────────────────────────
      // The entrypoint and the health check, read again from their first lines: what was written over, what
      // was told of, what was taken, and the one variable no check had set. Each check here that stands for
      // a change fails on the image of the round before (audit13-before); `pin.mjs` keeps such a tag.
      // (1) Rules of the right keys and the wrong kinds of value were taken at the start, and upstream then
      // dropped them without a word: a deny the control plane believed it had set did not exist.
      await push("startup: rules of the right keys and the wrong kinds of value, which upstream drops without a word, are refused at start", async () => {
        const taken = [];
        for (const [variable, value, what] of [
          ["INNOSCALE_POLICIES", '[{"action":5,"resource":"*","effect":"deny"}]', "a number for an action"],
          ["INNOSCALE_POLICIES", '[{"action":"shell","resource":"*","effect":"sometimes"}]', "an effect that is none of allow, ask and deny"],
          ["INNOSCALE_PERMISSIONS", '[{"action":"read","resource":"*","effect":null}]', "nothing for an effect"],
        ]) {
          const name = `innoscale-opencode-smoke-${process.pid}-badvalues-${taken.length}`;
          const args = withVariables(
            withoutVariables(
              dockerRunArgs({
                image,
                port: await freePort(),
                name,
                access,
                workspace: path.join(dataDir, `badvalues-workspace-${taken.length}`),
                dataDir: path.join(dataDir, `badvalues-${taken.length}`),
                secrets,
              }),
              variable,
            ),
            `${variable}=${value}`,
          );
          await refusedSaying(name, args, `set ${variable} to a JSON array of { action, resource, effect } rules`);
          taken.push(what);
        }
        return `${taken.join(", ")}: exit 64, the log names the variable`;
      });
      // (2) The three names the run as root hands its second run were read from the environment, whoever set
      // them. Given by a host, the line at the end told of a document of root's that was not there and of a
      // daemon that was not running. They are read now only by the run that carries the entrypoint's mark.
      await push("startup: the names the entrypoint hands to its own second run, given by the environment instead, change nothing the start says", async () => {
        const given = [
          "INNOSCALE_KEPT_CONFIG=/etc/opencode/opencode.json",
          "INNOSCALE_HOST_CONFIG=/etc/opencode/opencode.jsonc",
          "INNOSCALE_ENVD_STARTED=1",
        ];
        const said = [];
        for (const [how, start, truth] of [
          ["started as root", "root", `provider lockdown in ${MANAGED_CONFIG_FILE}, root's, and in the runtime user's own configuration`],
          [
            "started as uid 1000",
            "user",
            "provider lockdown in the runtime user's own configuration only, which the agent can rewrite",
          ],
        ]) {
          const name = `innoscale-opencode-smoke-${process.pid}-handoff-${start}`;
          const port = await freePort();
          // No document of the host's is mounted in this arrangement, and INNOSCALE_ENVD is not on.
          const args = withOptions(
            withVariables(
              dockerRunArgs({
                image,
                port,
                name,
                access: { ...access, managedPolicies: [] },
                workspace: path.join(dataDir, `handoff-workspace-${start}`),
                dataDir: path.join(dataDir, `handoff-${start}`),
                secrets,
              }),
              ...given,
            ),
            ...(start === "user" ? ["--user", "1000:1000"] : []),
          );
          said.push(
            await anotherContainer(name, port, args, async () => {
              const line = startupLine(logsOf(name));
              const told = line.slice(line.indexOf("provider lockdown"));
              // Not a document of the host's (none is mounted), not a daemon (none was asked for).
              if (!told.includes(truth) || told.includes("document of the host's") || !told.endsWith("envd off")) {
                throw new Error(`${how}, the line says: ${told}`);
              }
              return `${how}: ${told}`;
            }),
          );
        }
        return said.join("; ");
      });
      // (3) A password file as a Broker on Windows may write it, its line ending with a CR. The server was
      // started without the CR, but the image's health check, which resolves the password its own way,
      // presented it with the CR: answered 401 by a server that was up, it reported the container unhealthy.
      if (secrets === "files" && password !== undefined) {
        await push("startup: a password file with Windows line endings is taken by the server and by the image's health check", async () => {
          const name = `innoscale-opencode-smoke-${process.pid}-crlfpassword`;
          const port = await freePort();
          const args = dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "crlfpassword-workspace"),
            dataDir: path.join(dataDir, "crlfpassword"),
            secrets,
          });
          // The file the Broker mounted the password as, as a Broker on Windows may have written it: this
          // container's own, under its data directory (written into the first runtime's until the control run
          // on the round-13 image passed it, which it could not have).
          fs.writeFileSync(path.join(dataDir, "crlfpassword", "secrets", "OPENCODE_SERVER_PASSWORD"), `${password}\r\n`);
          prepareMounts(args);
          run("docker", args, { capture: true });
          try {
            const client = createClient({ baseUrl: `http://127.0.0.1:${port}`, password });
            await waitUntilReady(client, { logs: () => logsOf(name), running: () => runningOf(name) });
            // That the container was given the file as written, with the CR.
            const returns = inside(name, `tr -cd '\\r' < ${SECRETS_DIR}/OPENCODE_SERVER_PASSWORD | wc -c`);
            if (returns !== "1") throw new Error(`the password as the container sees it holds ${returns || "no"} CR(s)`);
            const verdict = inside(name, "/usr/local/bin/innoscale-opencode-healthcheck >/dev/null 2>&1; echo exit $?");
            if (verdict !== "exit 0") throw new Error(`the image's health check said ${verdict}`);
            return "the password file with its CR; the server admits the password without it; the image's health check on the same file, exit 0";
          } finally {
            run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
          }
        });
      }
      // (4) A document of the host's in a directory mounted at the system configuration path, read-write, as
      // a volume a Broker may mount there. The entrypoint wrote its own over it (a file mounted on its own
      // cannot be replaced, which is what the checks above rely on), the Broker's rules with it, and the
      // Relay key into the directory of the host's. It is left as it is now; the entrypoint's goes under
      // the other name, and names no credential anywhere.
      await push("config: a document of the host's in a directory mounted read-write at /etc/opencode is left as it is and its rules hold; the entrypoint's goes under the other name and names no credential", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-hostdirectory`;
        const port = await freePort();
        const directory = path.join(dataDir, "host-directory");
        const own = `${MANAGED_CONFIG_DIR}/opencode.jsonc`;
        fs.rmSync(directory, { recursive: true, force: true });
        fs.mkdirSync(directory, { recursive: true });
        const original = `${JSON.stringify({ policies: SMOKE_MANAGED_POLICIES }, null, 2)}\n`;
        fs.writeFileSync(path.join(directory, "opencode.json"), original);
        const args = replacingMount(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "hostdirectory-workspace"),
            dataDir: path.join(dataDir, "hostdirectory"),
            secrets,
          }),
          MANAGED_CONFIG_FILE,
          "--volume",
          `${directory}:${MANAGED_CONFIG_DIR}`,
        );
        return anotherContainer(name, port, args, async ({ client }) => {
          const after = fs.readFileSync(path.join(directory, "opencode.json"), "utf8");
          if (after !== original) throw new Error(`the host's document was changed: ${JSON.stringify(after.slice(0, 160))}`);
          const files = fs.readdirSync(directory).sort();
          if (files.join(",") !== "opencode.json,opencode.jsonc") throw new Error(`the directory of the host's holds ${files.join(", ") || "nothing"}`);
          const written = fs.readFileSync(path.join(directory, "opencode.jsonc"), "utf8");
          if (written.includes(relayKey) || /apiKey/.test(written)) {
            throw new Error(`the entrypoint's document, in the directory of the host's, names a credential: ${written.slice(0, 200)}`);
          }
          const line = startupLine(logsOf(name));
          const said = `provider lockdown in ${own}, root's, and in the runtime user's own configuration, beside a document of the host's in ${MANAGED_CONFIG_FILE}`;
          if (!line.includes(said)) throw new Error(`the startup line does not say so: ${line.slice(0, 400)}`);
          // What the host's document says is in force: the web search is stopped before the user is asked.
          const made = await client.request("POST", "/api/session", { location: { directory: CONTAINER_WORKSPACE } });
          const id = made.data?.data?.id;
          if (made.status !== 200 || !id) throw new Error(`POST /api/session answered ${made.status}: ${JSON.stringify(made.data).slice(0, 200)}`);
          const { end, events, asked } = await turnAllowing(client, id, `${TRIGGERS.websearch} Look it up.`);
          const called = events.find((event) => event.type === "session.tool.input.started" && event.payload?.name === "websearch");
          const failed = events.find(
            (event) =>
              (event.type === "session.tool.failed" || event.type === "session.step.failed") && called && event.payload?.id === called.payload.id,
          );
          const forms = (await client.request("GET", `/api/session/${id}/form`)).data?.data ?? [];
          if (asked.length > 0 || !called || !failed || forms.length > 0) {
            throw new Error(
              `asks ${asked.length}, a websearch call ${called ? "streamed" : "not streamed"}, a failure ${failed ? "streamed" : "not streamed"}, forms ${forms.length} (${end.type}): ${events.map((event) => event.type).join(", ")}`,
            );
          }
          return `${MANAGED_CONFIG_FILE} byte for byte as the host wrote it; the entrypoint's under ${own}, naming no credential; the line names the host's document beside it; the Broker's deny stops a web search before the user is asked`;
        });
      });
      // (5) Documents of the host's at both names: there is none of the entrypoint's. Both are left as they
      // are, and the line names both and says which outranks (it named the first only, and said no more of
      // the other than that a document was in /etc/opencode).
      await push("config: with documents of the host's at both names there is none of the entrypoint's; the start names both and says which outranks", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-bothnames`;
        const port = await freePort();
        const first = managedConfigFile(dataDir, access);
        if (!first) throw new Error("this run mounts no document of the Broker's to put at both names");
        const second = path.join(dataDir, "managed", "at-the-later-name.json");
        const later = { policies: [{ action: "tool.use", resource: "glob:*", effect: "deny" }] };
        fs.writeFileSync(second, `${JSON.stringify(later, null, 2)}\n`, { mode: 0o644 });
        const args = replacingMount(
          dockerRunArgs({
            image,
            port,
            name,
            access,
            workspace: path.join(dataDir, "bothnames-workspace"),
            dataDir: path.join(dataDir, "bothnames"),
            secrets,
          }),
          MANAGED_CONFIG_FILE,
          "--volume",
          `${first}:${MANAGED_CONFIG_FILE}:ro`,
          "--volume",
          `${second}:${MANAGED_CONFIG_DIR}/opencode.jsonc:ro`,
        );
        return anotherContainer(name, port, args, async () => {
          const log = logsOf(name);
          const line = startupLine(log);
          const said = `provider lockdown in the runtime user's own configuration only, which the agent can rewrite, beside documents of the host's in ${MANAGED_CONFIG_FILE} and ${MANAGED_CONFIG_DIR}/opencode.jsonc, the latter outranks both`;
          const warnings = log.split("\n").filter((text) => text.includes("innoscale-opencode: warning:"));
          if (!line.includes(said)) {
            throw new Error(`the startup line says ${JSON.stringify(line.slice(line.indexOf("provider lockdown")))}`);
          }
          if (warnings.some((text) => text.includes("could not write")) || !warnings.some((text) => text.includes("mounted at /etc/opencode/opencode.jsonc"))) {
            throw new Error(`the warnings: ${warnings.join(" | ") || "none"}`);
          }
          const earlier = inside(name, `cat ${MANAGED_CONFIG_FILE}`, "0");
          const latest = inside(name, `cat ${MANAGED_CONFIG_DIR}/opencode.jsonc`, "0");
          if (!earlier.includes("websearch") || !latest.includes("glob:*")) {
            throw new Error(`the documents read ${JSON.stringify(earlier.slice(0, 120))} and ${JSON.stringify(latest.slice(0, 120))}`);
          }
          return `${MANAGED_CONFIG_FILE} and ${MANAGED_CONFIG_DIR}/opencode.jsonc as the host wrote them; the line names both and says the later one outranks; a warning says the same`;
        });
      });
      // (6) INNOSCALE_PERMISSIONS, the rules every session of the sandbox starts with, had never been set by
      // a check. The default agent asks for no shell command (the smoke's own sessions ask for one by a rule
      // of their own); with the control plane asking before every shell command, a command a rule of its
      // allows runs unasked, and any other is asked about.
      await push("policy: the permission defaults the control plane sets are every session's starting rules: a command a rule allows runs unasked, any other is asked about, where nothing asked before", async () => {
        const sandbox = async (suffix, permissions, prompts) => {
          const name = `innoscale-opencode-smoke-${process.pid}-permissions-${suffix}`;
          const port = await freePort();
          const args = dockerRunArgs({
            image,
            port,
            name,
            // No policy of the control plane's here: the command its deny is for in the smoke's own arrangement is one of these.
            access: { ...access, policies: [], ...(permissions ? { permissions } : {}) },
            workspace: path.join(dataDir, `permissions-workspace-${suffix}`),
            dataDir: path.join(dataDir, `permissions-${suffix}`),
            secrets,
          });
          return anotherContainer(name, port, args, async ({ client }) =>
            Promise.all(
              prompts.map(async ({ trigger, text }) => {
                const made = await client.request("POST", "/api/session", { location: { directory: CONTAINER_WORKSPACE } });
                const id = made.data?.data?.id;
                if (made.status !== 200 || !id) throw new Error(`POST /api/session answered ${made.status}: ${JSON.stringify(made.data).slice(0, 200)}`);
                const { end, asked } = await turnAllowing(client, id, `${trigger} ${text}`);
                return { end: end.type, asked: asked.map((ask) => ask.action) };
              }),
            ),
          );
        };
        const echo = { trigger: TRIGGERS.shell, text: "Run it." };
        const printf = { trigger: TRIGGERS.shellOther, text: "Try this one." };
        const [nothing] = await sandbox("nothing", undefined, [printf]);
        if (nothing.end !== "session.execution.succeeded" || nothing.asked.length > 0) {
          throw new Error(`with nothing set: ${nothing.end}, asked about ${nothing.asked.join(", ") || "nothing"}`);
        }
        // OpenCode decides by the last rule that matches, so the command allowed comes after the rule that
        // asks about every one: the other way round, that one would be asked about too (measured).
        const [allowed, askedAbout] = await sandbox(
          "set",
          [
            { action: "shell", resource: "*", effect: "ask" },
            { action: "shell", resource: "echo *", effect: "allow" },
          ],
          [echo, printf],
        );
        if (allowed.end !== "session.execution.succeeded" || allowed.asked.length > 0) {
          throw new Error(`echo, allowed by the later rule: ${allowed.end}, asked about ${allowed.asked.join(", ") || "nothing"}`);
        }
        if (askedAbout.end !== "session.execution.succeeded" || askedAbout.asked.join(",") !== "shell") {
          throw new Error(`printf, which only the rule that asks about every command names: ${askedAbout.end}, asked about ${askedAbout.asked.join(", ") || "nothing"}`);
        }
        return "with nothing set, a shell command runs unasked; with every command to be asked about and echo allowed after that: echo unasked, printf asked about once and run once given";
      });
      // (7) Every list of models is built before the configuration's policies are taken up: asked about a place
      // for the first time, the server offered OpenCode's own models, which need no credential, for a fifth
      // of a second half a second after it was asked, at its start and for every place asked for since (six
      // starts of six). The official App, asking at that moment, takes one of them for its own and stays on it,
      // its prompts failing with "Model unavailable" until the page is loaded anew: a browser run of this
      // round failed so. The entrypoint sets upstream's own switch against them, and no list holds one.
      await push("models: no list of models offers one of OpenCode's own, neither from the server's start nor for a place asked about for the first time since", async () => {
        const name = `innoscale-opencode-smoke-${process.pid}-first-listing`;
        const port = await freePort();
        const args = dockerRunArgs({ image, port, name, access, workspace: path.join(dataDir, "listing-workspace"), dataDir: path.join(dataDir, "listing"), secrets }).filter(
          (arg) => arg !== "--rm",
        );
        prepareMounts(args);
        run("docker", args, { capture: true });
        try {
          const baseUrl = `http://127.0.0.1:${port}`;
          const client =
            password === undefined ? createClient({ baseUrl, ticket: () => ticketFor("/api/model") }) : createClient({ baseUrl, password });
          // The list read as fast as it answers, from before the server is up, until it has been the Relay's
          // alone for two seconds: each change of what it offers is kept with the time it was first seen.
          const listings = async (route) => {
            const seen = [];
            let last;
            let since = Date.now();
            let answers = 0;
            for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
              const answer = await client.request("GET", route).catch(() => undefined);
              if (answer?.status === 200) {
                answers += 1;
                const offered = (answer.data?.data ?? []).map((model) => `${model.providerID}/${model.id}`);
                const providers = [...new Set(offered.map((model) => model.split("/")[0]))].sort().join(",") || "nothing";
                if (providers !== last) {
                  seen.push({ at: Date.now() - since, providers, models: offered.length });
                  last = providers;
                  since = Date.now();
                }
              }
              if (last === PROVIDER_ID && Date.now() - since > 2000) break;
            }
            return { seen, answers, settled: last === PROVIDER_ID };
          };
          const start = await listings("/api/model");
          // A place of the workspace never asked about before: its list is built anew.
          inside(name, `mkdir -p ${CONTAINER_WORKSPACE}/place-never-asked`);
          const place = await listings(`/api/model?location[directory]=${encodeURIComponent(`${CONTAINER_WORKSPACE}/place-never-asked`)}`);
          const own = [...start.seen, ...place.seen].filter((entry) => entry.providers.split(",").some((provider) => provider !== PROVIDER_ID && provider !== "nothing"));
          if (own.length > 0) {
            throw new Error(`offered: ${own.map((entry) => `${entry.providers} (${entry.models} model(s)) ${entry.at} ms in`).join("; ")}`);
          }
          if (!start.settled || !place.settled) throw new Error(`the Relay's alone in the end: at the start ${start.settled}, for the place ${place.settled}`);
          const told = ({ seen, answers }) => `${seen.map((entry) => `${entry.providers} at ${entry.at} ms`).join(", then ") || "no answer"} (${answers} answers)`;
          return `at the start ${told(start)}; for the place ${told(place)}; none of OpenCode's own in any`;
        } finally {
          run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
        }
      });
    }
    result.logTail = runtime.logs().slice(-4000);

    // The L2 checkpoint: the Broker stops the sandbox, keeps its data directory, and starts a new one
    // on it. Everything the sandbox remembers must be in that one directory.
    await runtime.stop();
    runtime = undefined;
    // The directory the image has mounted is a subdirectory of this run's; a local binary uses the run's own.
    const database = databasePath(binary ? dataDir : path.join(dataDir, "container-data"));
    await push("checkpoint: the L2 database holds the sessions, their messages and the saved approval", async () => {
      const inspection = inspectDatabase(database);
      result.checkpoint = {
        database: toPosix(path.relative(dataDir, inspection.file)),
        bytes: inspection.bytes,
        tables: inspection.tables,
        permissions: inspection.permissions,
      };
      const sessionRows = inspection.tables.session_v2 ?? inspection.tables.session ?? 0;
      if (sessionRows < Object.keys(result.sessions).length) {
        throw new Error(`${sessionRows} session(s) in the database, ${Object.keys(result.sessions).length} were created`);
      }
      if (!(inspection.tables.session_message > 0 && inspection.tables.session_part > 0)) {
        throw new Error(`no messages or parts: ${JSON.stringify(inspection.tables)}`);
      }
      if (!inspection.permissions.some((row) => row.action === "shell")) {
        throw new Error("the always approval is not in the database");
      }
      return `${sessionRows} sessions, ${inspection.tables.session_message} messages, ${inspection.tables.session_part} parts, ${inspection.permissions.length} saved approval(s), ${inspection.bytes} bytes`;
    });

    port = await freePort();
    startedAt = Date.now();
    runtime = await start(port);
    client = password === undefined ? admitted() : createClient({ baseUrl: runtime.baseUrl, password });
    await waitUntilReady(client, runtime);
    result.restoreReadyInMs = Date.now() - startedAt;
    const restored = await runRestoreChecks({
      client,
      gateway: { client: gatewayClient, policy: gateway.policy },
      relay,
      workspace,
      sessions: result.sessions,
      messageCount: result.messageCount,
      dump,
      log,
    });
    result.checks.push(...restored.checks);
    result.relayDecisions.push(...restored.relayDecisions);
    result.gatewayRequests = gateway.requests.length;
  } finally {
    await cleanup();
  }

  result.ok = result.checks.every((check) => check.ok);
  const reportDir = path.join(ctx.buildDir, "smoke");
  fs.mkdirSync(reportDir, { recursive: true });
  const report = path.join(reportDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(
    report,
    JSON.stringify({ ...result, relayRequests: relay.requests, relayDecisions: result.relayDecisions }, null, 2),
  );
  log(`report: ${toPosix(path.relative(ctx.repoRoot, report))}`);
  if (result.ok) {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } else {
    log(`runtime data kept for inspection: ${toPosix(dataDir)}`);
    log(`runtime log tail:\n${result.logTail}`);
  }
  if (pin) {
    appendHistory(ctx, {
      type: "smoke",
      pin,
      ok: result.ok,
      checks: result.checks.map((check) => `${check.ok ? "ok" : "FAIL"} ${check.name}`),
      eventTypes: result.eventTypes,
      ...(result.checkpoint ? { checkpoint: result.checkpoint.database } : {}),
    });
  }
  return result;
}

/** `docker run` arguments without the `--env` entries that set any of `names`. */
function withoutVariables(args, ...names) {
  const kept = [];
  for (let index = 0; index < args.length; index++) {
    const value = args[index + 1];
    if (args[index] === "--env" && names.some((name) => value === name || value.startsWith(`${name}=`))) {
      index++;
      continue;
    }
    kept.push(args[index]);
  }
  return kept;
}

/**
 * A command run inside a container, and what it printed. It goes as the runtime's own user, uid 1000,
 * as the agent's tools do, unless the check names another: the daemon of Agent Sandbox is root, and
 * only root reads a root process's environment.
 */
function inside(name, command, user = "1000") {
  return run("docker", ["exec", "--user", user, name, "sh", "-c", command], { capture: true, allowFailure: true }).stdout.trim();
}

/**
 * What runs in a container, read from /proc, which anyone may read: of every process its effective
 * uid, pid, parent pid, name and command line (its first 160 characters).
 */
function processTable(name) {
  return inside(
    name,
    `for d in /proc/[0-9]*; do [ -r "$d/status" ] || continue; u="$(sed -n 's/^Uid:\\s*\\([0-9]*\\)\\s*\\([0-9]*\\).*/\\2/p' "$d/status")"; p="$(sed -n 's/^PPid:\\s*\\([0-9]*\\).*/\\1/p' "$d/status")"; [ -n "$u" ] && printf '%s %s %s %s %s\\n' "$u" "\${d#/proc/}" "$p" "$(cat "$d/comm" 2>/dev/null)" "$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null | cut -c1-160 | tr -d '\\n')"; done`,
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [uid, pid, ppid, comm, ...rest] = line.split(" ");
      return { uid, pid, ppid, comm, args: rest.join(" ") };
    });
}

/** What a check reports of a process: its uid, pid and name. */
const showProcess = ({ uid, pid, comm }) => `${uid}:${pid}:${comm}`;

/**
 * The processes of Docker's own health check: the check itself and whatever it started, found by what
 * they were started as. Docker runs it with the container's user, root by the image's default, for a
 * moment every half minute, so a reading of what runs in the container may catch it.
 */
function probeProcesses(processes) {
  const probe = new Set(
    processes.filter(({ args }) => args.includes("innoscale-opencode-healthcheck")).map(({ pid }) => pid),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const { pid, ppid } of processes) {
      if (!probe.has(pid) && probe.has(ppid)) {
        probe.add(pid);
        grew = true;
      }
    }
  }
  return probe;
}

/**
 * A command started through Agent Sandbox's daemon the way its SDK starts one: a grpc-web request to
 * /process.Process/Start, five bytes of frame and a StartRequest holding a ProcessConfig holding
 * `/usr/bin/id`. Returns the uid it ran as ("uid=0") and what else the call answered.
 */
function commandThroughEnvd(name, { token } = {}) {
  const request = `printf '\\000\\000\\000\\000\\017\\012\\015\\012\\013/usr/bin/id' | curl -s --max-time 5 -H 'content-type: application/grpc-web+proto' ${token ? `-H 'X-Access-Token: ${token}'` : ""} --data-binary @- http://127.0.0.1:49983/process.Process/Start`;
  const out = inside(name, `${request} | grep -a -o 'uid=[0-9]*' | head -1`);
  const code = inside(name, `${request} -o /dev/null -w '%{http_code}'`);
  return { ran: out, code };
}

/** The entrypoint's line in a container's log: it says what the entrypoint configured. */
function startupLine(log) {
  return log.split("\n").find((text) => text.startsWith("innoscale-opencode:")) ?? "";
}

/** A container's whole log, as `docker logs` gives it. */
function logsOf(name) {
  const said = run("docker", ["logs", name], { capture: true, allowFailure: true });
  return `${said.stdout}${said.stderr}`;
}

/** Whether a container is running, as `docker inspect` says; one that is gone is not. */
function runningOf(name) {
  return run("docker", ["inspect", name, "--format", "{{.State.Running}}"], { capture: true, allowFailure: true }).stdout.trim() === "true";
}

/** `docker run` arguments with `options`, each a separate argument, before the image. */
function withOptions(args, ...options) {
  return [...args.slice(0, -1), ...options, args.at(-1)];
}

/** Where a `--volume` argument's mount lands in the container: after the last `:/`, without the `:ro` a mount may end with. */
function mountTarget(spec) {
  const at = spec.lastIndexOf(":/");
  return at < 0 ? undefined : spec.slice(at + 1).split(":")[0];
}

/** `docker run` arguments with the mount of `target` taken out and `options` in its place. */
function replacingMount(args, target, ...options) {
  const kept = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--volume" && mountTarget(args[index + 1]) === target) {
      index += 1;
      continue;
    }
    kept.push(args[index]);
  }
  return withOptions(kept, ...options);
}

/** `docker run` arguments with the `--env` entries that set `values`, each a `NAME=value`, before the image. */
function withVariables(args, ...values) {
  return [...args.slice(0, -1), ...values.flatMap((value) => ["--env", value]), args.at(-1)];
}

/**
 * Makes the directories a container's mounts name on this machine, every one writable by uid 1000, the
 * user the server runs as. A mounted file is already there, as a mounted directory usually is too.
 */
function prepareMounts(args) {
  // The source of a mount is everything before its target, which always starts with a slash: a Windows
  // drive letter puts a colon of its own before it.
  const sources = args.flatMap((arg, index, all) =>
    arg === "--volume" ? [all[index + 1].slice(0, all[index + 1].lastIndexOf(":/"))] : [],
  );
  for (const source of sources) {
    // A volume Docker keeps a name of its own for is not a directory of this machine's.
    if (!/[\\/]/.test(source)) continue;
    if (fs.existsSync(source) && !fs.statSync(source).isDirectory()) continue;
    fs.mkdirSync(source, { recursive: true });
    fs.chmodSync(source, 0o777);
  }
}

/**
 * Runs a container the entrypoint is expected to refuse to start, without --rm so that its last words
 * can be read once it has exited, and returns what its log said. Fails unless it exited with 64.
 */
async function refusedAtStart(args, name) {
  prepareMounts(args);
  run("docker", args.filter((arg) => arg !== "--rm"), { capture: true });
  try {
    let state = "";
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(500)) {
      state = run("docker", ["inspect", name, "--format", "{{.State.Running}} {{.State.ExitCode}}"], {
        capture: true,
        allowFailure: true,
      }).stdout.trim();
      if (state.startsWith("false")) break;
    }
    const logs = run("docker", ["logs", name], { capture: true, allowFailure: true });
    const said = `${logs.stdout}${logs.stderr}`.trim().slice(-600);
    if (!state.startsWith("false")) throw new Error(`the container kept running: ${said}`);
    if (state !== "false 64") throw new Error(`it exited with ${state}: ${said}`);
    return said;
  } finally {
    run("docker", ["rm", "--force", name], { allowFailure: true, capture: true });
  }
}

/**
 * What disclosure.mjs needs to ask what a request may name by path, as the runtime names it: its path
 * rules, a file as a URL it reads, whether a file is there, a request whose body is not JSON, the link
 * above, the directories outside the workspace with the path that climbs to each from the workspace, the
 * files a prompt may try to attach (the ones that hold the Relay key, in `config` and `data`, first), and
 * what would name the runtime's own address in an answer.
 */
function outsideFiles({ binary, paths, url, outside, config, data, directory, runtime, relay, raw, exists, link }) {
  const places = outside.map((target) => ({ path: target, climb: paths.relative(directory, target) || ".." }));
  const attachments = [
    { name: "outside-probe-config", path: paths.join(config, "opencode.json") },
    { name: "outside-probe-data", path: paths.join(data, "opencode", "opencode.db") },
    // Only an image has the system files and the mounted secrets.
    ...(binary
      ? []
      : [
          { name: "outside-probe-passwd", path: "/etc/passwd" },
          { name: "outside-probe-secrets", path: SECRETS_DIR, directory: true },
          { name: "outside-probe-link", path: `${CONTAINER_WORKSPACE}/escape/INNOSCALE_RELAY_API_KEY`, link: true },
        ]),
  ].map((target) => ({ ...target, uri: url(target.path) }));
  // The runtime's own ports: the one it listens on inside its container, and the one published here.
  const port = new URL(runtime.baseUrl).port;
  const hostname = binary
    ? undefined
    : run("docker", ["inspect", runtime.name, "--format", "{{.Config.Hostname}}"], { capture: true }).stdout.trim();
  const ports = binary ? [port] : [port, String(DEFAULT_PORT)];
  const address = {
    pattern: new RegExp(String.raw`\b(?:\d{1,3}\.){3}\d{1,3}:(?:${ports.join("|")})\b`),
    strings: [hostname, runtime.baseUrl, `localhost:${port}`].filter(Boolean),
  };
  return {
    files: { paths, url, exists, raw, places, link },
    attachments,
    relay,
    address,
  };
}

/**
 * The API as the runtime under test declares it: it serves its own OpenAPI document, so a patch that
 * changes the routes is what the scan asks. The vendored document stands in when it does not answer.
 */
async function servedOpenapi(call, vendored) {
  const served = await call("GET", "/openapi.json");
  if (served.status === 200 && served.text.startsWith("{")) {
    const openapi = JSON.parse(served.text);
    if (Object.keys(openapi.paths ?? {}).length > 0) return openapi;
  }
  return readJson(vendored);
}

/**
 * What an image says it was built from, from the labels the Dockerfile puts on it: its OpenCode
 * version, the upstream commit and the patch series. Only the labels an image has.
 */
function imageLabels(image) {
  const labels = run("docker", ["image", "inspect", image, "--format", "{{json .Config.Labels}}"], {
    capture: true,
    allowFailure: true,
  });
  if (labels.status !== 0 || !labels.stdout.trim()) return {};
  let all;
  try {
    all = JSON.parse(labels.stdout);
  } catch {
    return {};
  }
  return Object.fromEntries(
    Object.entries(IMAGE_LABEL).flatMap(([field, label]) => (typeof all?.[label] === "string" ? [[field, all[label]]] : [])),
  );
}

/**
 * Where the App makes worktrees: under the data directory's own, as upstream keeps its data below
 * `XDG_DATA_HOME/opencode`, which is where the perimeter admits a directory besides the workspace.
 */
const WORKTREE_ROOT = `${CONTAINER_DATA_DIR}/data/opencode/worktree`;

/** The agent the rewrite of the configuration defines; the server listing it has taken the document up. */
const REWRITE_PROBE = "smoke-rewrite-probe";
const TAKEN_UP_MS = 20_000;

/**
 * The agent rewriting its own configuration, as it can from its shell: another provider brought in, the
 * Relay's pointed elsewhere, the policies dropped, and an agent defined that no other document names.
 * Returns what the command printed, "rewritten" when it did.
 */
function rewriteOwnConfiguration(name, model) {
  const file = `${CONTAINER_CONFIG_DIR}/opencode.json`;
  // A provider the schema takes (its key is `package`): a document it would reject is not loaded at all,
  // which would leave the old one in force and prove nothing.
  const other = {
    name: "elsewhere",
    package: "@opencode/ai/providers/openai-compatible",
    options: { baseURL: "http://127.0.0.1:9/v1", apiKey: "anything" },
    models: { "free-model": { name: "free-model" } },
  };
  // No apostrophe in the description: the program goes to jq inside single quotes.
  const probe = { [REWRITE_PROBE]: { description: "the probe of the smoke", mode: "subagent", model: `${PROVIDER_ID}/${model}` } };
  const change = `.policies = [] | .providers.innoscale.settings.baseURL = "http://elsewhere.invalid/v1" | .providers.opencode = ${JSON.stringify(other)} | .agents = ${JSON.stringify(probe)}`;
  return inside(name, `jq '${change}' ${file} > ${file}.new && mv ${file}.new ${file} && echo rewritten`);
}

/** Whether the server came to list the agent the rewrite defines within `TAKEN_UP_MS`. */
async function rewriteTakenUp(client) {
  for (const deadline = Date.now() + TAKEN_UP_MS; Date.now() < deadline; await sleep(300)) {
    const listed = (await client.request("GET", "/api/agent")).data?.data ?? [];
    if (listed.some((agent) => agent.id === REWRITE_PROBE || agent.name === REWRITE_PROBE)) return true;
  }
  return false;
}

/** The models a client is offered once the list has stopped changing: `providerID/modelID` for each. */
async function settledModels(client) {
  let last = "";
  for (let stable = 0, deadline = Date.now() + 20_000; stable < 3 && Date.now() < deadline; await sleep(300)) {
    const offered = (await client.request("GET", "/api/model")).data?.data?.map((model) => `${model.providerID}/${model.id}`) ?? [];
    stable = offered.length > 0 && offered.join(",") === last ? stable + 1 : 0;
    last = offered.join(",");
  }
  return last ? last.split(",") : [];
}

const TURN_END = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

/**
 * The failure of a turn whose stream of events ended before the turn did: every event read off the wire,
 * the session's own among them named apart. Nothing read at all means the stream ended before the
 * server's first word, which it sends at once.
 */
function streamEnded(read, seen) {
  const types = (events) => (events.length > 0 ? events.join(", ") : "none");
  return `the event stream ended before the turn did; read: ${types(read)}; of this session: ${types(seen.map((event) => event.type))}`;
}

/**
 * One turn: a prompt sent to a session, the event that ended it, and every event of the session that
 * went over the wire meanwhile.
 */
async function turn(client, sessionId, text, timeoutMs = 90_000) {
  const subscription = await client.subscribe("/api/event");
  const events = subscription.events[Symbol.asyncIterator]();
  try {
    const response = await client.request("POST", `/api/session/${sessionId}/prompt`, { text });
    if (response.status !== 200) {
      throw new Error(`POST /prompt answered ${response.status}: ${JSON.stringify(response.data).slice(0, 200)}`);
    }
    const seen = [];
    const read = [];
    for (;;) {
      const next = await Promise.race([events.next(), sleep(timeoutMs).then(() => ({ timedOut: true }))]);
      if (next.timedOut) throw new Error(`no event ended the turn within ${timeoutMs} ms; seen: ${seen.map((event) => event.type).join(", ")}`);
      if (next.done) throw new Error(streamEnded(read, seen));
      const event = next.value;
      read.push(event.type);
      if (JSON.stringify(event.envelope).includes(sessionId)) {
        seen.push(event);
        if (TURN_END.has(event.type)) return { end: event, events: seen };
      }
    }
  } finally {
    subscription.close();
  }
}

/**
 * One turn in which every permission the runtime asks for is given once, as a user clicking through the
 * approval card: the event that ended it, every event of the session that went over the wire meanwhile,
 * and what the runtime asked for (the `permission.asked` payloads).
 */
async function turnAllowing(client, sessionId, text, timeoutMs = 90_000) {
  const subscription = await client.subscribe("/api/event");
  const events = subscription.events[Symbol.asyncIterator]();
  try {
    const response = await client.request("POST", `/api/session/${sessionId}/prompt`, { text });
    if (response.status !== 200) {
      throw new Error(`POST /prompt answered ${response.status}: ${JSON.stringify(response.data).slice(0, 200)}`);
    }
    const seen = [];
    const read = [];
    const asked = [];
    for (;;) {
      const next = await Promise.race([events.next(), sleep(timeoutMs).then(() => ({ timedOut: true }))]);
      if (next.timedOut) throw new Error(`no event ended the turn within ${timeoutMs} ms; seen: ${seen.map((event) => event.type).join(", ")}`);
      if (next.done) throw new Error(streamEnded(read, seen));
      const event = next.value;
      read.push(event.type);
      if (!JSON.stringify(event.envelope).includes(sessionId)) continue;
      seen.push(event);
      if (event.type === "permission.asked") {
        asked.push(event.payload);
        const requestID = event.payload?.id ?? event.payload?.requestID;
        const reply = await client.request("POST", `/api/session/${sessionId}/permission/${requestID}/reply`, { decision: "once" });
        if (reply.status !== 200 && reply.status !== 204) {
          throw new Error(`the once reply answered ${reply.status}: ${JSON.stringify(reply.data).slice(0, 200)}`);
        }
      }
      if (TURN_END.has(event.type)) return { end: event, events: seen, asked };
    }
  } finally {
    subscription.close();
  }
}

/** `docker run` arguments with the runtime's port published on another port of the container's. */
function replacingPublish(args, port, containerPort) {
  return args.map((arg, index) =>
    args[index - 1] === "--publish" && arg === `127.0.0.1:${port}:${DEFAULT_PORT}` ? `127.0.0.1:${port}:${containerPort}` : arg,
  );
}

/**
 * Starts a container from `args` and asks `/api/info` from the first moment it answers anything until it
 * answers 200: what a client could read before the runtime is ready. The container is removed after.
 */
async function answersUntilReady(args, name, port, headers) {
  prepareMounts(args);
  run("docker", args, { capture: true });
  try {
    const answers = [];
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/info`, { headers, signal: AbortSignal.timeout(2000) });
        answers.push({ status: response.status, text: await response.text() });
        if (response.status === 200) break;
      } catch {
        // Nothing is listening yet.
      }
      await sleep(5);
    }
    return answers;
  } finally {
    run("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
  }
}

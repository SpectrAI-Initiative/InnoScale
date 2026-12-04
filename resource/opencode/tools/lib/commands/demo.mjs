import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { run } from "../exec.mjs";
import { APP_SERVER_URL } from "../build.mjs";
import { startGateway } from "../gateway.mjs";
import { toPosix } from "../pins.mjs";
import { startRelay } from "../relay.mjs";
import { createTicketIssuer, signTicket } from "../ticket.mjs";
import {
  DEFAULT_MODEL,
  createClient,
  freePort,
  startDockerRuntime,
  startLocalRuntime,
  waitUntilReady,
} from "../runtime.mjs";

/**
 * Everything a browser needs to try the official App against one runtime: the mock Relay, the runtime
 * (image or locally built executable) with Runtime Tickets enabled, and the mock Gateway with its page
 * that mounts the App into `#opencode-slot`. `demo` and `e2e` both start from here. The result's
 * `stop()` shuts everything down in order. By default the Broker passes no server password, the posture
 * the pin recommends; with `password` true it passes one, as a Broker written before that may. With
 * `noEgress` the sandbox stands on a network with no way out (`startDockerRuntime`).
 */
export async function startAppStack(
  ctx,
  { pinId, binary, image, secrets = "files", password: withPassword = false, noEgress = false, model = DEFAULT_MODEL, port, log = console.log, root, name },
) {
  if (Boolean(binary) === Boolean(image)) {
    throw new Error("need exactly one of --binary <path> or --image <image>");
  }
  const appDir = path.join(ctx.distAppDir, pinId);
  const entry = path.join(appDir, "embed", "opencode-app.js");
  if (!fs.existsSync(entry)) {
    throw new Error(
      `${toPosix(path.relative(ctx.repoRoot, entry))} is missing: build the image with build-image --with-app first`,
    );
  }

  const relayKey = crypto.randomBytes(24).toString("hex");
  const password = withPassword ? crypto.randomBytes(24).toString("base64url") : undefined;
  const relay = await startRelay({ apiKey: relayKey, model });
  const issuer = createTicketIssuer();
  const sandboxId = `${name}-${pinId}`;
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  const access = {
    ...(password === undefined ? {} : { password }),
    relayUrl: binary ? relay.url : relay.url.replace("127.0.0.1", "host.docker.internal"),
    relayKey,
    model,
    ticket: { publicKey: issuer.publicKey, sandboxId, privateKey: issuer.privateKey },
  };
  const runtimePort = await freePort();
  const runtime = binary
    ? await startLocalRuntime({ binary, port: runtimePort, workspace, dataDir, access, log })
    : await startDockerRuntime({ image, port: runtimePort, name: `innoscale-opencode-${name}`, access, workspace, dataDir, secrets, noEgress });
  let gateway;
  const stop = async () => {
    if (gateway) await gateway.close();
    await runtime.stop();
    await relay.close();
  };
  try {
    // Without a password the stack's own requests are admitted the way the Gateway's are.
    const client =
      password === undefined
        ? createClient({
            baseUrl: runtime.baseUrl,
            ticket: () => signTicket(issuer.privateKey, { sandboxId, opencodeSessionId: "any", userId: "demo" }),
          })
        : createClient({ baseUrl: runtime.baseUrl, password });
    const info = await waitUntilReady(client, runtime);
    gateway = await startGateway({
      appDir,
      pinId,
      runtime,
      ticket: { privateKey: issuer.privateKey, sandboxId },
      port: port ?? 0,
      log,
    });
    return {
      appDir,
      relay,
      runtime,
      gateway,
      issuer,
      sandboxId,
      workspace,
      dataDir,
      version: info?.version,
      // The Relay key, which the browser must never be given: for a test to look for it in what the browser got.
      relayKey,
      // The server password when the Broker passed one, for the same test; undefined when it made none.
      password,
      /** A client for the runtime itself, admitted as the Gateway's requests are: for setup, as the Broker would talk to it. */
      client,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * Serves the stack for a person to click through, and prints the page's URL. Runs until interrupted
 * or, with `minutes`, for that long. The workspace and the L2 data directory under `.build/demo/`
 * are kept between runs, so sessions from an earlier run are still listed: that is the L2 checkpoint
 * at work.
 */
export async function demo(
  ctx,
  { pinId, binary, image, secrets = "files", password = false, model = DEFAULT_MODEL, port, minutes, log = console.log },
) {
  const root = path.join(ctx.buildDir, "demo");
  // The read tool's sample, for the "[smoke:read]" prompt.
  const sample = path.join(root, "workspace", "hello.txt");
  if (!fs.existsSync(sample)) fs.writeFileSync(sample, "hello from the InnoScale workspace\n", { flag: "wx" });
  const stack = await startAppStack(ctx, { pinId, binary, image, secrets, password, model, port, log, root, name: "demo" });
  try {
    log(`OpenCode ${stack.version ?? "?"}, pin ${pinId}`);
    log(`workspace (mounted into the runtime): ${toPosix(stack.workspace)}`);
    log(`L2 data directory: ${toPosix(stack.dataDir)}`);
    log(
      `prompts the mock Relay answers: "[smoke:read] …" runs the read tool on hello.txt, "[smoke:shell] …" a shell command that needs approval, "[smoke:slow] …" a long streamed reply, anything else a short greeting`,
    );
    log(`demo ready: ${stack.gateway.url}   (Ctrl+C to stop${minutes ? `, or in ${minutes} min` : ""})`);
    // Requirement §7.1: one round with curl through the Gateway's stand-in, which signs a ticket for
    // whoever asks; the real Gateway wants the user's login cookie instead.
    log("one round with curl:");
    log(`  GATEWAY=${stack.gateway.url}`);
    log(`  curl -s -X POST "$GATEWAY${APP_SERVER_URL}/api/session" -H 'content-type: application/json' -d '{}'   # data.id is the session id`);
    log(`  curl -s -X POST "$GATEWAY${APP_SERVER_URL}/api/session/<id>/prompt" -H 'content-type: application/json' -d '{"text":"[smoke:read] Read hello.txt."}'`);
    log(`  curl -s "$GATEWAY${APP_SERVER_URL}/api/session/<id>/message?limit=200&order=asc"                        # the round's messages`);
    if (minutes) await new Promise((resolve) => setTimeout(resolve, minutes * 60_000));
    else await new Promise((resolve) => process.once("SIGINT", resolve));
  } finally {
    await stack.stop();
    log("demo stopped; the workspace and the data directory were kept");
  }
  return { url: stack.gateway.url, workspace: stack.workspace, dataDir: stack.dataDir, requests: stack.gateway.requests };
}

/** The image a demo starts by default: the one build-image tags for the pin, when it exists. */
export function defaultDemoImage(ctx, pinId) {
  const image = `innoscale-opencode-runtime:${pinId}`;
  const probe = run("docker", ["image", "inspect", image, "--format", "{{.Id}}"], { capture: true, allowFailure: true });
  return probe.status === 0 ? image : undefined;
}

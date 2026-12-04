import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { APP_MANIFEST, buildDrift } from "./build.mjs";
import { runDisclosureChecks } from "./disclosure.mjs";
import { exportSession, messageParts } from "./export.mjs";
import { readJson } from "./pins.mjs";
import { QUESTION, REFUSAL, SHELL_OUTPUT, TOOLS, TOOLS_FILE, TRIGGERS } from "./relay.mjs";
import { DEFAULT_MODEL, PROVIDER_ID, basicAuth, createClient, sleep } from "./runtime.mjs";
import { TICKET_MAX_TTL_SECONDS, signTicket } from "./ticket.mjs";

const TERMINAL = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);
const DEFAULT_TIMEOUT = 90_000;
/** The file the shell command appends to; whether it ran is a fact on disk. */
const MARKER = "shell-ran.txt";

/** Text a session streamed, whatever the delta field is called in this pin. */
function streamedText(events) {
  return events
    .filter((event) => event.type === "session.text.delta")
    .map((event) => event.payload?.delta ?? event.payload?.text ?? event.payload?.part?.text ?? "")
    .join("");
}

/** Records every check with its outcome and logs it as it settles. */
export function checker(log) {
  const checks = [];
  const check = async (name, run) => {
    try {
      const detail = await run();
      checks.push({ name, ok: true, detail });
      log(`ok    ${name}${detail ? ` — ${detail}` : ""}`);
      return true;
    } catch (error) {
      checks.push({ name, ok: false, error: error.message });
      log(`FAIL  ${name} — ${error.message}`);
      return false;
    }
  };
  return { checks, check };
}

/**
 * Subscribes to the runtime's event stream and keeps every event. `waitFor` resolves with the next event
 * of a session that no earlier wait has taken, so a session can be waited on again for its following turn.
 */
async function eventLog(client, { dump, log }) {
  const events = [];
  const consumed = new WeakSet();
  const waiters = new Set();
  const subscription = await client.subscribe("/api/event");
  // Set when the server ended the stream itself. A wait that comes after it fails at once, saying so,
  // instead of timing out ninety seconds later as if the event were merely late.
  let ended;
  const pump = (async () => {
    for await (const event of subscription.events) {
      events.push(event);
      if (dump) log(JSON.stringify(event.envelope).slice(0, 600));
      for (const waiter of waiters) waiter();
    }
    ended = new Error(`the event stream ended after ${events.length} event(s), before the run was over`);
    for (const waiter of waiters) waiter();
  })().catch((error) => {
    if (error?.name !== "AbortError") log(`event stream ended: ${error.message}`);
  });

  const forSession = (sessionId) => events.filter((event) => JSON.stringify(event.envelope).includes(sessionId));

  const waitFor = (sessionId, predicate, description, timeoutMs = DEFAULT_TIMEOUT) =>
    new Promise((resolve, reject) => {
      const tick = () => {
        if (ended) {
          clearTimeout(timer);
          waiters.delete(tick);
          reject(ended);
          return;
        }
        const found = forSession(sessionId).find((event) => !consumed.has(event) && predicate(event));
        if (!found) return;
        consumed.add(found);
        clearTimeout(timer);
        waiters.delete(tick);
        resolve(found);
      };
      const timer = setTimeout(() => {
        waiters.delete(tick);
        const seen = [...new Set(forSession(sessionId).map((event) => event.type))].join(", ") || "none";
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${description}; events so far: ${seen}`));
      }, timeoutMs);
      waiters.add(tick);
      tick();
    });

  return {
    events,
    forSession,
    waitFor,
    finished: (sessionId, description = "the turn to finish") =>
      waitFor(sessionId, (event) => TERMINAL.has(event.type), description),
    close: async () => {
      subscription.close();
      await pump;
    },
  };
}

async function createSession(client, sessionDirectory, permissions, model) {
  const response = await client.request("POST", "/api/session", {
    location: { directory: sessionDirectory },
    model: { providerID: PROVIDER_ID, id: model },
    ...(permissions ? { permissions } : {}),
  });
  if (response.status !== 200) {
    throw new Error(`POST /api/session answered ${response.status}: ${JSON.stringify(response.data)}`);
  }
  return response.data.data.id;
}

/** Sends a prompt; returns how long the runtime took to accept it (requirement §8.2: at most 500 ms). */
async function prompt(client, sessionId, text) {
  const started = performance.now();
  const response = await client.request("POST", `/api/session/${sessionId}/prompt`, { text });
  if (response.status !== 200) {
    throw new Error(`POST /prompt answered ${response.status}: ${JSON.stringify(response.data)}`);
  }
  return { acceptedInMs: Math.round(performance.now() - started) };
}

async function replyTo(client, event, decision) {
  const requestID = event.payload?.id ?? event.payload?.requestID ?? event.payload?.request?.id;
  const sessionID = event.payload?.sessionID;
  if (!requestID || !sessionID) {
    throw new Error(`permission.asked names no request: ${JSON.stringify(event.payload).slice(0, 300)}`);
  }
  const response = await client.request("POST", `/api/session/${sessionID}/permission/${requestID}/reply`, {
    decision,
  });
  if (response.status !== 200 && response.status !== 204) {
    throw new Error(`the ${decision} reply answered ${response.status}: ${JSON.stringify(response.data)}`);
  }
}

/** Lines the shell command has written to the marker file so far. */
function markerRuns(workspace) {
  const marker = path.join(workspace, MARKER);
  return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0;
}

/**
 * `markerRuns`, asked again until it is `expected` (five seconds at most), for a line the runtime has
 * just written: the workspace is read through its mount, and what the runtime wrote there may take a
 * moment to show on this side of it.
 */
async function markerRunsSettled(workspace, expected) {
  let runs = markerRuns(workspace);
  for (const deadline = Date.now() + 5_000; runs !== expected && Date.now() < deadline; await sleep(200)) runs = markerRuns(workspace);
  return runs;
}

/**
 * Exercises one runtime end to end against the mock relay: a streamed reply, the read tool, the file
 * tools (write, edit, glob, grep), a shell command that needs approval, a rejected command, an "always"
 * approval, an interrupt, a command the control plane denied, the export of a session and, when `ticket`
 * (an issuer's private key and sandbox id) is given, the Gateway's tickets.
 *
 * `client` reaches the runtime itself, which is what its health, auth and ticket checks need. With
 * `gateway` (`{ client }`, the Gateway's stand-in of gateway.mjs) every session flow goes through it
 * instead, as the official App's requests do: `/api/opencode/...`, a fresh ticket per request and no
 * password anywhere on that side. `workspace` is the directory on this machine that the checks read;
 * `sessionDirectory` is the same place as the runtime names it, which differs for a container.
 * Returns every check with its outcome, the event types that actually went over the wire and the
 * sessions it created, for `runRestoreChecks`.
 */
export async function runSmoke({
  client,
  gateway,
  relay,
  workspace,
  sessionDirectory = workspace,
  secrets = [],
  // Whether the Broker passed a server password; without one, tickets are the only way in.
  password = true,
  ticket,
  policies = [],
  // Policies the Broker mounted at the image's system configuration path (images only).
  managedPolicies = [],
  model = DEFAULT_MODEL,
  expectedVersion,
  // How long the runtime took from starting to answering, for requirement §8.2's readiness budget.
  readyInMs,
  // The pin's record: the upstream commit and the patch series an image and an App must be built from.
  pin,
  // What the image under test says it was built from, its labels; a local executable says nothing.
  image,
  // The official App build for the pin under test, when there is one: it must name the same pin, version and patches.
  app,
  // What a client the Gateway admits could get out of the runtime, for disclosure.mjs's checks.
  disclosure,
  // What the runtime has written to its log so far, for the log to be read once the flows are over.
  runtimeLog,
  dump,
  log,
}) {
  const { checks, check } = checker(log);
  const flow = gateway?.client ?? client;
  const stream = await eventLog(flow, { dump, log });
  const forSession = stream.forSession;
  const waitFor = stream.waitFor;
  const finished = stream.finished;
  const createSessionHere = (permissions) => createSession(flow, sessionDirectory, permissions, model);
  // Waits for a session's turn to end, allowing every tool it asks about on the way, as a user clicking
  // through would; the file tools ask for nothing in the pin's default configuration.
  const finishedAllowing = async (sessionId) => {
    for (;;) {
      const event = await waitFor(
        sessionId,
        (event) => TERMINAL.has(event.type) || event.type === "permission.asked",
        "the turn to finish",
      );
      if (TERMINAL.has(event.type)) return event;
      await replyTo(flow, event, "once");
    }
  };
  const sessions = {};
  let runtimeVersion;

  let snapshot;
  try {
    await check("health: /api/info reports the expected version", async () => {
      const info = await client.request("GET", "/api/info");
      if (info.status !== 200) throw new Error(`/api/info answered ${info.status}: ${JSON.stringify(info.data)}`);
      runtimeVersion = info.data?.version;
      if (expectedVersion && runtimeVersion !== expectedVersion) {
        throw new Error(`the runtime reports version ${runtimeVersion}, expected ${expectedVersion}`);
      }
      // Requirement §8.2 gives the whole cold start, sandbox included, 60 s; the runtime's own part is this.
      if (readyInMs > 60_000) throw new Error(`the runtime was not ready for ${Math.round(readyInMs / 1000)} s`);
      return `version ${runtimeVersion}; ready in ${(readyInMs / 1000).toFixed(1)} s`;
    });

    if (image) {
      // Gate I3, first of the runtime itself: the patches can change under one pin id, and an image built
      // before a change would pass every other check while not being the build the pin now describes.
      await check("build: the image is built from the pin's current source and patches", async () => {
        const drift = buildDrift("the image", image, pin);
        if (drift.length > 0) throw new Error(`${drift.join("; ")}: rebuild it with build-image`);
        return `upstream ${pin.upstream.commit.slice(0, 12)}, patch series ${pin.patchesSeries.slice(0, 12)}`;
      });
    }

    if (app) {
      // Gate I3 of the requirement: the App a front end loads and the runtime it talks to are one build,
      // patches included: a patch can change the protocol the App bundles.
      await check("build: the App names the same pin, version and patch series as the runtime", async () => {
        const manifest = readJson(path.join(app.dir, APP_MANIFEST));
        if (manifest.pinId !== app.pinId) throw new Error(`the App was built for pin ${manifest.pinId}`);
        if (manifest.opencodeVersion !== runtimeVersion) {
          throw new Error(`the App was built from OpenCode ${manifest.opencodeVersion}, the runtime is ${runtimeVersion}`);
        }
        const drift = buildDrift("the App", manifest, pin);
        if (drift.length > 0) throw new Error(`${drift.join("; ")}: rebuild it with build-image --with-app`);
        const index = fs.readFileSync(path.join(app.dir, "index.html"), "utf8");
        if (!index.includes(`<meta name="innoscale-pin" content="${app.pinId}">`)) {
          throw new Error("index.html does not name the pin");
        }
        return `pin ${manifest.pinId}, OpenCode ${manifest.opencodeVersion}, patch series ${pin.patchesSeries.slice(0, 12)}, App digest ${manifest.digest.slice(0, 12)}`;
      });
    }

    await check(
      password
        ? "auth: the API admits the server password and refuses a request without it or with another"
        : "auth: with no password passed, the API refuses every password: a ticket is the only way in",
      async () => {
        const status = async (authorization) => {
          const response = await fetch(`${client.baseUrl}/api/session`, {
            headers: authorization === undefined ? {} : { authorization },
            signal: AbortSignal.timeout(30_000),
          });
          // Consume the body, so the connection is free for the next request.
          await response.text();
          return response.status;
        };
        const problems = [];
        if ((await status()) !== 401) problems.push("a request without credentials was not refused");
        for (const guess of ["", "opencode", "password"]) {
          if ((await status(basicAuth(guess))) !== 401) problems.push(`the password ${JSON.stringify(guess)} was admitted`);
        }
        if (password && (await status(basicAuth(secrets[1]))) !== 200) problems.push("the server password was not admitted");
        if (problems.length > 0) throw new Error(problems.join("; "));
        return password ? "401 without it and with another, 200 with it" : "401 to every password tried";
      },
    );

    // The Gateway's tickets, as the runtime's third patch verifies them. The control plane holds the private key;
    // here the same code signs for the test.
    if (ticket) {
      const claims = { sandboxId: ticket.sandboxId, opencodeSessionId: "smoke", userId: "smoke-user" };
      const bearer = (token) => createClient({ baseUrl: client.baseUrl, ticket: () => token });
      const infoStatus = (token) => bearer(token).request("GET", "/api/info").then((response) => response.status);
      await check("ticket: the Gateway's ticket is accepted where the password is", async () => {
        const status = await infoStatus(signTicket(ticket.privateKey, claims));
        if (status !== 200) throw new Error(`/api/info answered ${status} with a valid ticket`);
      });
      // A ticket is good for seconds. A pairing code is traded, with no credential at all, for a session token
      // that lives 30 days; with a perimeter on the runtime issues no code, whatever asks (pin patch 8).
      await check("ticket: a ticket buys no pairing code, and no pairing link is redeemed", async () => {
        const asked = [["with a ticket", await bearer(signTicket(ticket.privateKey, claims)).request("POST", "/api/pair")]];
        if (password) asked.push(["with the password", await client.request("POST", "/api/pair")]);
        for (const [how, answer] of asked) {
          if (answer.status !== 403 || !/ForbiddenError/.test(answer.text)) {
            throw new Error(`POST /api/pair ${how} answered ${answer.status}: ${answer.text.slice(0, 160)}`);
          }
        }
        const redeemed = await fetch(`${client.baseUrl}/auth/connect/none`, { headers: { accept: "application/json" } });
        const body = await redeemed.text();
        if (redeemed.status === 200 || /"token"/.test(body)) throw new Error(`/auth/connect answered ${redeemed.status}: ${body.slice(0, 160)}`);
        return `403 ForbiddenError ${asked.map(([how]) => how).join(" and ")}; /auth/connect answered ${redeemed.status}`;
      });
      await check("ticket: an expired ticket is refused", async () => {
        const status = await infoStatus(signTicket(ticket.privateKey, claims, { now: Date.now() - 120_000 }));
        if (status !== 401) throw new Error(`expected 401, got ${status}`);
      });
      // A ticket is made for the request that carries it. One signed to live for hours would be, for hours, a
      // credential in the open between the Gateway and the sandbox (pin patch 9).
      await check("ticket: a ticket signed to outlive the hour is refused, as an expired one is", async () => {
        const halfHour = await infoStatus(signTicket(ticket.privateKey, claims, { ttlSeconds: 30 * 60 }));
        if (halfHour !== 200) throw new Error(`a ticket for 30 minutes answered ${halfHour}`);
        for (const ttlSeconds of [TICKET_MAX_TTL_SECONDS + 60, 24 * 60 * 60, 30 * 24 * 60 * 60]) {
          // Signed beyond the hour on purpose, which the issuer allows only when told: the runtime is to refuse it.
          const status = await infoStatus(signTicket(ticket.privateKey, claims, { ttlSeconds, longer: true }));
          if (status !== 401) throw new Error(`a ticket for ${ttlSeconds} s answered ${status}`);
        }
        return "200 for 30 minutes, 401 for an hour and a minute, a day and 30 days";
      });
      await check("ticket: a ticket signed by another key is refused", async () => {
        const status = await infoStatus(signTicket(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), claims));
        if (status !== 401) throw new Error(`expected 401, got ${status}`);
      });
      await check("ticket: a ticket for another sandbox is refused", async () => {
        const status = await infoStatus(signTicket(ticket.privateKey, { ...claims, sandboxId: "another-sandbox" }));
        if (status !== 401) throw new Error(`expected 401, got ${status}`);
      });
      await check("ticket: a ticket a claim short of the contract, or under another algorithm, is refused", async () => {
        // Signed by the right key, so only the claim and the algorithm can be what refuses them.
        const forge = (header, payload) => {
          const h = Buffer.from(JSON.stringify(header)).toString("base64url");
          const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
          const signature = sign(null, Buffer.from(`${h}.${p}`), createPrivateKey(ticket.privateKey)).toString("base64url");
          return `${h}.${p}.${signature}`;
        };
        const exp = Math.floor(Date.now() / 1000) + 30;
        const short = forge({ alg: "EdDSA" }, { sandboxId: claims.sandboxId, opencodeSessionId: "smoke", exp });
        const other = forge({ alg: "HS256" }, { ...claims, exp });
        const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ ...claims, exp })).toString("base64url")}.`;
        for (const [name, token] of [["without userId", short], ["under HS256", other], ["unsigned", unsigned]]) {
          const status = await infoStatus(token);
          if (status !== 401) throw new Error(`a ticket ${name} answered ${status}`);
        }
      });
      await check("ticket: a session runs end to end on tickets alone", async () => {
        // A fresh ticket per request, the way the Gateway does it, naming the session once it exists.
        let guestSession = "new-session";
        const guest = createClient({
          baseUrl: client.baseUrl,
          ticket: () => signTicket(ticket.privateKey, { ...claims, opencodeSessionId: guestSession }),
        });
        guestSession = await createSession(guest, sessionDirectory, undefined, model);
        await prompt(guest, guestSession, "Say hello to the Gateway.");
        const end = await finished(guestSession);
        if (!streamedText(forSession(guestSession)).includes("InnoScale mock relay")) {
          throw new Error(`the reply did not stream (${end.type})`);
        }
        return end.type;
      });
    }

    sessions.plain = await createSessionHere();
    await check("prompt: accepted within 500 ms, streamed and completed", async () => {
      const { acceptedInMs } = await prompt(flow, sessions.plain, "Say hello.");
      const end = await finished(sessions.plain);
      const text = streamedText(forSession(sessions.plain));
      if (!text.includes("InnoScale mock relay")) {
        throw new Error(`the streamed text was ${JSON.stringify(text.slice(0, 200))}`);
      }
      if (acceptedInMs > 500) throw new Error(`the prompt was accepted after ${acceptedInMs} ms (requirement §8.2: 500 ms)`);
      return `${end.type}; accepted in ${acceptedInMs} ms; "${text.trim().slice(0, 48)}"`;
    });

    fs.writeFileSync(path.join(workspace, "hello.txt"), "hello from the InnoScale workspace\n");
    sessions.reader = await createSessionHere();
    await check("tool: read returns the file's contents through the model", async () => {
      await prompt(flow, sessions.reader, `${TRIGGERS.read} Read hello.txt and tell me what it says.`);
      const end = await finished(sessions.reader);
      // The tool's name travels on session.tool.input.started; session.tool.called carries its input.
      const called = forSession(sessions.reader).find(
        (event) => event.type === "session.tool.input.started" && event.payload?.name === "read",
      );
      if (!called) throw new Error(`no read tool call was streamed (${end.type})`);
      const success = forSession(sessions.reader).find(
        (event) => event.type === "session.tool.success" && event.payload?.id === called.payload.id,
      );
      if (!success) throw new Error(`the read call ${called.payload.id} did not succeed`);
      const text = streamedText(forSession(sessions.reader));
      if (!text.includes("hello from the InnoScale workspace")) {
        throw new Error(`the file contents did not reach the reply: ${JSON.stringify(text.slice(0, 200))}`);
      }
      return end.type;
    });

    // The file tools the agent loop offers, each with a fact to show for it: what the write and the edit
    // did is on disk, and what glob and grep found went back to the model.
    sessions.writer = await createSessionHere();
    await check("tools: write, edit, glob and grep run in the sandbox, in that order, and their results reach the model", async () => {
      const before = relay.results.length;
      await prompt(flow, sessions.writer, `${TRIGGERS.tools} Use the file tools.`);
      const end = await finishedAllowing(sessions.writer);
      const events = forSession(sessions.writer);
      const calls = events.filter((event) => event.type === "session.tool.input.started");
      const ran = calls.map((event) => event.payload?.name);
      if (JSON.stringify(ran) !== JSON.stringify(TOOLS)) throw new Error(`the tools called were ${JSON.stringify(ran)} (${end.type})`);
      for (const call of calls) {
        if (!events.some((event) => event.type === "session.tool.success" && event.payload?.id === call.payload.id)) {
          const failed = events.find((event) => (event.type === "session.tool.failed" || event.type === "session.tool.error") && event.payload?.id === call.payload.id);
          throw new Error(`the ${call.payload.name} call did not succeed: ${failed ? failureText(failed) : `no result was streamed (${end.type})`}`);
        }
      }
      const file = path.join(workspace, TOOLS_FILE.name);
      const onDisk = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
      if (onDisk !== TOOLS_FILE.edited) throw new Error(`${TOOLS_FILE.name} holds ${JSON.stringify(onDisk?.slice(0, 200))}`);
      const results = relay.results.slice(before);
      const of = (tool) => results.filter((result) => result.tool === tool);
      for (const tool of TOOLS) {
        if (of(tool).length !== 1) {
          throw new Error(`${of(tool).length} ${tool} result(s) reached the model: ${JSON.stringify(results.map((result) => [result.tool, String(result.content).slice(0, 80)]))}`);
        }
      }
      const found = String(of("glob")[0].content);
      if (!found.includes(TOOLS_FILE.name)) throw new Error(`glob answered ${JSON.stringify(found.slice(0, 200))}`);
      const match = String(of("grep")[0].content);
      if (!match.includes("second line, edited")) throw new Error(`grep answered ${JSON.stringify(match.slice(0, 200))}`);
      return `${end.type}; the file holds the edited text, glob and grep found it`;
    });

    // The question tool asks the user through a form, which the App shows as a card: it appears on the
    // session's form route, the answer goes back through the reply route, and from there to the model.
    sessions.asker = await createSessionHere();
    await check("tools: question asks the user through a form, and the answer reaches the model", async () => {
      const before = relay.results.length;
      await prompt(flow, sessions.asker, `${TRIGGERS.question} Ask me.`);
      let form;
      for (const deadline = Date.now() + 30_000; !form && Date.now() < deadline; await sleep(200)) {
        const listed = await flow.request("GET", `/api/session/${sessions.asker}/form`);
        form = (listed.data?.data ?? []).find((item) => item.metadata?.kind === "question");
      }
      if (!form) throw new Error(`no form was asked: ${JSON.stringify(forSession(sessions.asker).map((event) => event.type))}`);
      const field = form.fields?.[0];
      if (field?.description !== QUESTION.asked) throw new Error(`the form asks ${JSON.stringify(field)}`);
      const replied = await flow.request("POST", `/api/session/${sessions.asker}/form/${form.id}/reply`, {
        answer: { [field.key]: QUESTION.answered },
      });
      if (replied.status !== 200 && replied.status !== 204) {
        throw new Error(`the reply answered ${replied.status}: ${JSON.stringify(replied.data).slice(0, 200)}`);
      }
      const end = await finishedAllowing(sessions.asker);
      const events = forSession(sessions.asker);
      if (!events.some((event) => event.type === "form.replied")) throw new Error("no form.replied was streamed");
      const result = relay.results.slice(before).find((item) => item.tool === "question");
      // The tool quotes the question and the answer to the model: `"Which one?"="Blue"`.
      const expected = `"${QUESTION.asked}"="${QUESTION.answered}"`;
      if (!result || !String(result.content).includes(expected)) {
        throw new Error(`the model got ${JSON.stringify(String(result?.content).slice(0, 200))}, not ${expected}`);
      }
      return `${end.type}; "${QUESTION.asked}" answered "${QUESTION.answered}" through the form routes`;
    });
    sessions.sheller = await createSessionHere([{ action: "shell", resource: "*", effect: "ask" }]);
    await check("permission: a shell command waits for approval, then runs once allowed", async () => {
      await prompt(flow, sessions.sheller, `${TRIGGERS.shell} Run the command.`);
      const asked = await waitFor(sessions.sheller, (event) => event.type === "permission.asked", "permission.asked");
      if (markerRuns(workspace) !== 0) throw new Error("the command ran before it was approved");
      await replyTo(flow, asked, "once");
      const end = await finished(sessions.sheller);
      const text = streamedText(forSession(sessions.sheller));
      if (!text.includes(SHELL_OUTPUT)) {
        throw new Error(`the command output did not reach the reply (${end.type}): ${JSON.stringify(text.slice(0, 200))}`);
      }
      return `${end.type}; the command ran`;
    });

    await check("permission: a rejected shell command does not run", async () => {
      const before = markerRuns(workspace);
      await prompt(flow, sessions.sheller, `${TRIGGERS.shell} Run it again.`);
      const asked = await waitFor(sessions.sheller, (event) => event.type === "permission.asked", "a second permission.asked");
      await replyTo(flow, asked, "reject");
      const end = await finished(sessions.sheller);
      if (markerRuns(workspace) !== before) throw new Error("the rejected command ran anyway");
      return `${end.type}; the command was not executed`;
    });

    // "always" saves the approval in the L2 database, so the same command runs again without asking, in this
    // process and in the next one (see runRestoreChecks). The marker gains a line per run.
    sessions.repeater = await createSessionHere([{ action: "shell", resource: "*", effect: "ask" }]);
    await check("permission: an always reply lets the same command run again without asking", async () => {
      const before = markerRuns(workspace);
      await prompt(flow, sessions.repeater, `${TRIGGERS.shell} Run this one for always.`);
      const asked = await waitFor(sessions.repeater, (event) => event.type === "permission.asked", "permission.asked");
      await replyTo(flow, asked, "always");
      const first = await finished(sessions.repeater);
      if (first.type !== "session.execution.succeeded" || (await markerRunsSettled(workspace, before + 1)) !== before + 1) {
        throw new Error(`the command did not run after the always reply (${first.type})`);
      }
      await prompt(flow, sessions.repeater, `${TRIGGERS.shell} And once more.`);
      const end = await finished(sessions.repeater);
      const asks = forSession(sessions.repeater).filter((event) => event.type === "permission.asked").length;
      if (asks !== 1) throw new Error(`the second command asked again (${asks} permission.asked in the session)`);
      if (end.type !== "session.execution.succeeded" || (await markerRunsSettled(workspace, before + 2)) !== before + 2) {
        throw new Error(`the second command did not run (${end.type})`);
      }
      return `${end.type}; the second command ran without asking`;
    });

    sessions.slow = await createSessionHere();
    await check("interrupt: a streaming turn stops and reports the interrupt", async () => {
      await prompt(flow, sessions.slow, `${TRIGGERS.slow} Keep going for a while.`);
      await waitFor(sessions.slow, (event) => event.type === "session.text.delta", "the first streamed text");
      const result = await flow.request("POST", `/api/session/${sessions.slow}/interrupt`);
      if (result.status !== 200) throw new Error(`/interrupt answered ${result.status}: ${JSON.stringify(result.data)}`);
      const end = await finished(sessions.slow);
      if (end.type !== "session.execution.interrupted") throw new Error(`the turn ended with ${end.type}`);
      return end.type;
    });

    // Requirement §8.3, item 5: after an interrupt the session settles, it does not stay busy.
    await check("interrupt: the session is idle afterwards and takes a new prompt", async () => {
      await sleep(300);
      const before = forSession(sessions.slow);
      const stopped = before.findIndex((event) => event.type === "session.execution.interrupted");
      if (stopped === -1) throw new Error("no session.execution.interrupted was streamed");
      if (before.slice(stopped + 1).some((event) => event.type === "session.text.delta")) {
        throw new Error("text of the interrupted turn kept arriving after the interrupt");
      }
      await prompt(flow, sessions.slow, "Say hello once more.");
      const end = await finished(sessions.slow);
      if (end.type !== "session.execution.succeeded") throw new Error(`the new turn ended with ${end.type}`);
      const after = forSession(sessions.slow).slice(before.length);
      if (!streamedText(after).includes("InnoScale mock relay")) throw new Error("the new turn streamed no reply");
      return `${end.type}; no text arrived after the interrupt until the new prompt`;
    });

    // The control plane's forced deny (requirement F7). The default agent asks for no shell command, so
    // a policy is the only thing that stops it there; it is decided after the agent's and the session's
    // rules, so nothing a session does lifts it.
    const denied = async (name, trigger, tool, { noForm = false } = {}) => {
      await check(name, async () => {
        const session = await createSessionHere();
        sessions[`${tool}Denied`] = session;
        const before = markerRuns(workspace);
        await prompt(flow, session, `${trigger} Try this one.`);
        const end = await finished(session);
        const events = forSession(session);
        const asks = events.filter((event) => event.type === "permission.asked").length;
        if (asks !== 0) throw new Error(`the denied call asked for approval (${asks} permission.asked)`);
        if (markerRuns(workspace) !== before) throw new Error("the denied command ran");
        const called = events.find((event) => event.type === "session.tool.input.started" && event.payload?.name === tool);
        if (!called) throw new Error(`no ${tool} call was streamed (${end.type})`);
        if (events.some((event) => event.type === "session.tool.success" && event.payload?.id === called.payload.id)) {
          throw new Error("the denied call reported success");
        }
        const failure = events.find(
          (event) =>
            (event.type === "session.tool.failed" || event.type === "session.step.failed") &&
            event.payload?.id === called.payload.id,
        );
        if (!failure) {
          throw new Error(`the denied call reported no failure (${end.type}): ${JSON.stringify(events.map((event) => event.type))}`);
        }
        if (noForm) {
          // Web search first asks the user's leave on a form: the deny is to stop the call before even that.
          const listed = await flow.request("GET", `/api/session/${session}/form`);
          const forms = listed.data?.data ?? [];
          if (forms.length > 0) throw new Error(`the call got as far as asking the user: ${JSON.stringify(forms[0]).slice(0, 200)}`);
        }
        return `${end.type}; ${failureText(failure)}`;
      });
    };
    if (policies.length > 0) {
      await denied("policy: a deny the control plane set blocks the command, and nothing is asked", TRIGGERS.shellOther, "shell");
    }
    if (managedPolicies.length > 0) {
      // The sandbox's own rules say the fetch is fine; the document the Broker mounted says otherwise.
      await denied(
        "policy: a document the Broker mounted outranks what the sandbox sets for itself",
        TRIGGERS.webfetch,
        "webfetch",
      );
      // Web search needs no credential of its own: allowed once, it leaves the sandbox for OpenCode's own
      // search gateway. The mounted document stops the call before the user is even asked.
      await denied("policy: a document the Broker mounted stops web search, which needs no credential of its own", TRIGGERS.websearch, "websearch", {
        noForm: true,
      });
    }

    await check("secrets: a tool process cannot read the server password or the Relay key from its environment", async () => {
      sessions.inspector = await createSessionHere();
      await prompt(flow, sessions.inspector, `${TRIGGERS.env} Show me the environment.`);
      const end = await finished(sessions.inspector);
      const text = streamedText(forSession(sessions.inspector));
      if (!text.includes("SMOKE_TOOL_OK")) {
        throw new Error(`the environment dump did not come back (${end.type}): ${JSON.stringify(text.slice(0, 200))}`);
      }
      const leaked = secrets.filter((secret) => text.includes(secret));
      if (leaked.length > 0) throw new Error(`${leaked.length} secret(s) are visible to agent tools`);
      return `${text.split("\n").length} environment lines, no secrets`;
    });

    await check("relay: every model request carried the relay key", async () => {
      const unauthorized = relay.requests.filter((request) => !request.authorized);
      if (unauthorized.length > 0) throw new Error(`${unauthorized.length} request(s) arrived without the key`);
      const chats = relay.requests.filter((request) => request.path.endsWith("/chat/completions"));
      if (chats.length < 4) throw new Error(`only ${chats.length} chat requests reached the relay`);
      return `${chats.length} chat requests`;
    });

    // What a client is offered to run a session on. OpenCode brings providers of its own from the catalog in
    // the binary, one of which serves models that need no credential at all, from a public endpoint; the
    // runtime's configuration (the entrypoint's, for an image) makes the Relay the one provider in use, and
    // this reads the list back rather than trust it. For a second or two after start, while the catalog
    // loads and before the policy is applied, the list is empty or names those others: it is read until
    // the Relay's model is in it, and what is offered beside it is what stays offered.
    await check("models: the Relay's model is the only one a client is offered, with the limits stated for it", async () => {
      const names = (list) => JSON.stringify(Array.isArray(list) ? list.map((entry) => entry.id) : null);
      let offered;
      let previous;
      for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(300)) {
        previous = offered;
        offered = (await client.request("GET", "/api/model")).data?.data;
        // The list has settled once two reads in a row agree and the Relay's model is in them.
        if (Array.isArray(offered) && offered.some((entry) => entry.providerID === PROVIDER_ID) && names(offered) === names(previous)) {
          break;
        }
      }
      if (!Array.isArray(offered) || offered.length === 0) {
        throw new Error(`/api/model offers nothing: ${JSON.stringify(offered).slice(0, 200)}`);
      }
      const others = offered.filter((entry) => entry.providerID !== PROVIDER_ID);
      if (others.length > 0) {
        throw new Error(`also offered: ${others.map((entry) => `${entry.providerID}/${entry.id}`).join(", ")}`);
      }
      const relayModel = offered.find((entry) => entry.id === model);
      if (!relayModel) throw new Error(`the Relay's model ${model} is not among: ${offered.map((entry) => entry.id).join(", ")}`);
      const { context, output } = relayModel.limit ?? {};
      if (context !== 200_000 || output !== 32_000) throw new Error(`its limits are ${JSON.stringify(relayModel.limit)}`);
      return `${offered.length} model, ${relayModel.providerID}/${relayModel.id}, ${context} context and ${output} output`;
    });

    // A model call the Relay refuses. The turn ends as failed, with the refusal where the browser can read it;
    // the credential the runtime presented for that call must be in none of what it then reports.
    sessions.refused = await createSessionHere();
    await check("failure: a model call the Relay refuses fails the turn, and the credential is in none of what it reports", async () => {
      await prompt(flow, sessions.refused, `${TRIGGERS.fail} Say hello.`);
      const end = await finished(sessions.refused);
      if (end.type !== "session.execution.failed") throw new Error(`the turn ended with ${end.type}`);
      const shown = {
        events: JSON.stringify(forSession(sessions.refused).map((event) => event.envelope)),
        messages: (await client.request("GET", `/api/session/${sessions.refused}/message?limit=200&order=asc`)).text,
        export: (await client.request("GET", `/api/experimental/session/${sessions.refused}/export`)).text,
        session: (await client.request("GET", `/api/session/${sessions.refused}`)).text,
      };
      const leaked = Object.keys(shown).filter((place) => secrets.some((secret) => secret && shown[place].includes(secret)));
      if (leaked.length > 0) throw new Error(`a credential is in the ${leaked.join(", ")}`);
      // What the browser is told is the Relay's own refusal, for the user to see: that it was an authentication
      // failure, and what the Relay said.
      if (!shown.messages.includes("provider.auth") || !shown.messages.includes(REFUSAL.message)) {
        throw new Error(`the refusal did not reach the session's messages: ${shown.messages.slice(0, 400)}`);
      }
      return `${end.type}, the Relay's reason in the session; the credential in none of the ${Object.keys(shown).length} places`;
    });

    if (gateway) {
      // Nothing on the browser's side carries the password: the Gateway signs every request instead. It also
      // refuses what the protocol note says not to forward, as the real Gateway is to.
      await check("gateway: the flows reached the runtime through the Gateway alone, every request admitted and on a route the protocol note passes", async () => {
        // A request whose client went away before the runtime answered was dropped by the Gateway on
        // purpose (status 499 in its record): it is neither refused nor a runtime that could not be reached.
        const every = gateway.requests;
        const requests = every.filter((request) => !request.dropped);
        if (requests.length < 20) throw new Error(`only ${requests.length} request(s) went through the Gateway`);
        const blocked = requests.filter((request) => request.policy === "blocked");
        if (blocked.length > 0) {
          throw new Error(`${blocked.length} request(s) were for routes the protocol note says not to forward: ${JSON.stringify(blocked.slice(0, 3))}`);
        }
        const refused = requests.filter((request) => request.status === 401 || request.status === 403 || request.status >= 500);
        if (refused.length > 0) throw new Error(`${refused.length} request(s) were refused: ${JSON.stringify(refused.slice(0, 3))}`);
        if (!requests.some((request) => request.route.includes("/api/event"))) throw new Error("the event stream did not go through the Gateway");
        const sessionIds = new Set(requests.map((request) => /\/api\/session\/([^/]+)/.exec(request.route)?.[1]).filter(Boolean));
        const gone = every.length - requests.length;
        return `${requests.length} requests, ${sessionIds.size} sessions, none refused${gateway.policy === "enforced" ? ", none on a route the note refuses" : ""}${gone > 0 ? `, ${gone} dropped whose client had gone away` : ""}`;
      });
      // The runtime reads a path leniently: it decodes every segment once, ignores repeated slashes and
      // matches what is under /api/ without regard to case, so `/api/%63redential` and `/api/CREDENTIAL`
      // are `/api/credential` to it. A Gateway that matched on the path as written, refusing only what it
      // knew, could be talked past; this one reads it as the runtime does, forwards only a declared route
      // spelled as declared, and nothing else.
      await check("gateway: a route the note refuses is refused however its path is spelled, and a path that is no route is not forwarded", async () => {
        if (gateway.policy !== "enforced") throw new Error("the Gateway sorted no routes: the runtime served no OpenAPI document");
        const spelled = [
          ["GET", "/api/%63redential", 403],
          ["GET", "//api//credential", 403],
          ["POST", "/api/%70air", 403],
          ["GET", "/api/CREDENTIAL", 404],
          ["GET", "/api/not-a-route", 404],
        ];
        for (const [method, route, status] of spelled) {
          const response = await fetch(`${gateway.client.baseUrl}${route}`, {
            method,
            ...(method === "GET" ? {} : { body: "{}" }),
            signal: AbortSignal.timeout(30_000),
          });
          const body = await response.text();
          if (response.status !== status || !body.includes("the Gateway does not forward")) {
            throw new Error(`${method} ${route} answered ${response.status}: ${body.slice(0, 160)}`);
          }
        }
        // Why it matters: asked of the runtime itself, with a credential of its own, the spelling is nothing.
        const direct = [await client.request("GET", "/api/%63redential"), await client.request("GET", "/api/CREDENTIAL")];
        return `403 for /api/%63redential, //api//credential and POST /api/%70air, 404 for /api/CREDENTIAL and /api/not-a-route; the runtime itself answers the first and the fourth with ${direct.map((answer) => answer.status).join(" and ")}`;
      });
    }

    if (disclosure) {
      await runDisclosureChecks({
        check,
        secrets,
        relayKey: disclosure.relayKey ?? secrets[0],
        session: sessions.reader,
        directory: sessionDirectory,
        ...disclosure,
      });
    }

    if (runtimeLog) {
      // The log is where a credential would be written down for good, for whoever reads a sandbox's output
      // to find. A password the server made up is for nobody: the pin keeps it out of the log.
      await check("log: the runtime's log carries no credential, and names no password it made up", async () => {
        const text = runtimeLog();
        const carried = secrets.filter((secret) => secret && text.includes(secret));
        if (carried.length > 0) throw new Error(`${carried.length} credential(s) are in the log`);
        if (!password && /server password \S+/.test(text)) throw new Error("the log names the password the server made up");
        return `${text.length} characters, none of the ${secrets.length} credential(s)${password ? "" : ", and no password named"}`;
      });
    }

    // The L1 shape the control plane writes to COS: a session's messages and parts read back through the API.
    await check("export: a session's messages and parts read back as a snapshot (the L1 shape)", async () => {
      snapshot = await exportSession(flow, sessions.reader);
      const parts = snapshot.messages.flatMap(messageParts);
      const text = JSON.stringify(parts);
      if (snapshot.messages.length < 2) throw new Error(`only ${snapshot.messages.length} message(s) came back`);
      if (parts.length < 2) throw new Error(`only ${parts.length} part(s) came back`);
      if (!text.includes("hello from the InnoScale workspace")) throw new Error("the tool's output is not in the snapshot");
      return `${snapshot.messages.length} messages, ${parts.length} parts`;
    });
  } finally {
    await stream.close();
  }

  // The event stream is the one answer a request gets that never ends. Now that it is closed, what it carried
  // over the whole run is searched once for a credential.
  await check("events: nothing the runtime streamed to a client over the event stream carries a credential", async () => {
    const text = JSON.stringify(stream.events.map((event) => event.envelope));
    const leaked = secrets.filter((secret) => secret && text.includes(secret));
    if (leaked.length > 0) throw new Error(`${leaked.length} credential(s) are in the ${stream.events.length} events streamed`);
    return `${stream.events.length} events of ${new Set(stream.events.map((event) => event.type)).size} types, none with a credential`;
  });

  // One example per event type, with this machine's paths replaced, for the pin's protocol notes.
  const samples = {};
  for (const event of stream.events) samples[event.type] ??= redact(event.envelope, workspace);

  return {
    ok: checks.every((check_) => check_.ok),
    checks,
    eventTypes: [...new Set(stream.events.map((event) => event.type))].sort(),
    eventCount: stream.events.length,
    samples,
    // Paths inside the snapshot are the runtime's own; for a container they are not this machine's.
    snapshot: snapshot && redact(snapshot, sessionDirectory),
    relayDecisions: decisionsOf(relay),
    sessions,
    messageCount: snapshot?.messages.length ?? 0,
  };
}

/**
 * Runs against a runtime that was stopped and started again on the same L2 data directory, which is how
 * a sandbox comes back from a checkpoint (requirement §7.3): its sessions and their messages are still
 * there, and an approval saved with "always" still holds. `sessions` and `messageCount` come from
 * `runSmoke` on the first run of the same data directory. Like there, `gateway` routes the flows.
 */
export async function runRestoreChecks({ client, gateway, relay, workspace, sessions, messageCount, dump, log }) {
  const { checks, check } = checker(log);
  const flow = gateway?.client ?? client;
  const stream = await eventLog(flow, { dump, log });
  try {
    await check("restore: the sessions and their messages survive the restart", async () => {
      const snapshot = await exportSession(flow, sessions.reader);
      if (snapshot.messages.length !== messageCount) {
        throw new Error(`the session had ${messageCount} messages before, ${snapshot.messages.length} after`);
      }
      const text = JSON.stringify(snapshot.messages);
      if (!text.includes("hello from the InnoScale workspace")) throw new Error("the tool's output is not in the snapshot");
      const listed = await flow.request("GET", `/api/session/${sessions.repeater}`);
      if (listed.status !== 200) throw new Error(`GET the always session answered ${listed.status}`);
      return `${snapshot.messages.length} messages`;
    });

    await check("restore: an always approval outlives the restart", async () => {
      const before = markerRuns(workspace);
      await prompt(flow, sessions.repeater, `${TRIGGERS.shell} After the restart.`);
      const end = await stream.finished(sessions.repeater);
      const events = stream.forSession(sessions.repeater);
      const asks = events.filter((event) => event.type === "permission.asked").length;
      if (asks !== 0) throw new Error(`the command asked for approval again (${asks} permission.asked)`);
      const after = await markerRunsSettled(workspace, before + 1);
      if (end.type !== "session.execution.succeeded" || after !== before + 1) {
        // What the tool said, for the log: a line that did not show through the mount and a command that
        // did not run read the same in the marker file alone.
        const tools = events.filter((event) => event.type.startsWith("session.tool.") || event.type === "session.step.failed");
        throw new Error(
          `the command did not run (${end.type}; the marker file went from ${before} to ${after} line(s)): ${tools.map((event) => `${event.type} ${failureText(event)}`).join("; ").slice(0, 500)}`,
        );
      }
      if (!streamedText(stream.forSession(sessions.repeater)).includes(SHELL_OUTPUT)) {
        throw new Error("the command output did not reach the reply");
      }
      return `${end.type}; the saved approval was honored`;
    });
  } finally {
    await stream.close();
  }
  return {
    ok: checks.every((check_) => check_.ok),
    checks,
    relayDecisions: decisionsOf(relay),
  };
}

const decisionsOf = (relay) =>
  relay.decisions.map((decision) => (decision.kind === "tool" ? `tool:${decision.tool}` : decision.kind === "fail" ? "refused" : "text"));

/** The message a failed tool call or step carries, whatever the field is called in this pin. */
function failureText(event) {
  const payload = JSON.stringify(event.payload ?? {});
  const message = /"message":"((?:[^"\\]|\\.)*)"/.exec(payload)?.[1];
  return message ?? payload.slice(0, 160);
}

function redact(value, workspace) {
  const text = JSON.stringify(value);
  const replaced = text
    .replaceAll(JSON.stringify(workspace).slice(1, -1), "<workspace>")
    .replaceAll(workspace, "<workspace>")
    .replace(/C:\\\\Users\\\\[^\\\\"]+/g, "<home>");
  return JSON.parse(replaced);
}

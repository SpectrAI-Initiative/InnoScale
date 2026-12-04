import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_MANIFEST, APP_SERVER_URL, buildDrift } from "../build.mjs";
import { launchBrowser } from "../browser.mjs";
import { appendHistory, readJson, readPin, toPosix } from "../pins.mjs";
import { DEFAULT_MODEL, DEFAULT_PORT, PROVIDER_ID, createClient, noEgressFacts, sleep } from "../runtime.mjs";
import { REFUSAL, SHELL_OUTPUT, TRIGGERS } from "../relay.mjs";
import { checker } from "../smoke.mjs";
import { startAppStack } from "./demo.mjs";

/** The file the shell command appends to; whether it ran is a fact on disk. */
const MARKER = "shell-ran.txt";
const GREETING = "Hello from the InnoScale mock relay";
/**
 * The approval card's three buttons, enabled while it waits (session-permission-dock.tsx), in the
 * order the App renders them: reject, always, once. Requirement F7's three answers.
 */
const DECISION_BUTTON = { reject: 0, always: 1, once: 2 };
const PENDING_BUTTONS = `[...document.querySelectorAll('[data-slot="permission-footer-actions"] button')].filter((el) => !el.disabled)`;
const PENDING_COUNT = `${PENDING_BUTTONS}.length`;
/** The composer's stop button while a turn runs. */
const STOP_BUTTON = `[...document.querySelectorAll('button')].find((el) => /^停止$|^Stop$/.test(el.getAttribute('aria-label') || ''))`;
/** The composer: a contenteditable div on the page's session or draft screen. */
const COMPOSER = `[...document.querySelectorAll('[contenteditable="true"], textarea')].find((el) => el.offsetParent !== null)`;
/**
 * The App's own new-session control: the empty home's button, or the title bar's once sessions
 * exist. A draft route only opens for a tab the App made itself, so the button is the way in.
 */
const NEW_SESSION = `[document.querySelector('[data-action="home-new-session"]'), ...document.querySelectorAll('button')].find(
  (el) => el && (el.getAttribute('data-action') === 'home-new-session' || /新建会话|New session/.test(el.getAttribute('aria-label') || '')),
)`;

/**
 * The official App in a real browser, against one runtime, through the mock Gateway: the checks of
 * requirement §8.3 that only a browser can make (item 3, a streaming round through the Gateway; item
 * 6, the approval card's once, always and reject; item 5, the interrupt), and the embedding contract of
 * §6.3.1 (same-page mount, base path, iframe fallback). A headless Chromium is driven over its DevTools
 * protocol, typing into the App as a user would. Writes `.build/e2e/<time>.json`.
 */
export async function e2e(
  ctx,
  { pinId, binary, image, secrets, password = false, noEgress = false, model = DEFAULT_MODEL, browser, log = console.log },
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-opencode-e2e-"));
  const stack = await startAppStack(ctx, { pinId, binary, image, secrets, password, noEgress, model, log, root, name: "e2e" });
  const { checks, check } = checker(log);
  const { gateway } = stack;
  // Where the page went and what it said wrong, for a check that fails on what the App did by itself: a
  // document navigation is the browser loading a page, an in-page one the App's own routing.
  const started = Date.now();
  const navigations = [];
  const troubles = [];
  let mainFrame;
  let page;
  try {
    page = await launchBrowser({
      executable: browser,
      onEvent: (method, params) => {
        if (method === "Page.frameNavigated" && !params.frame.parentId) {
          mainFrame = params.frame.id;
          navigations.push({ at: Date.now() - started, kind: "document", url: params.frame.url.slice(0, 160) });
        } else if (method === "Page.navigatedWithinDocument" && params.frameId === mainFrame) {
          navigations.push({ at: Date.now() - started, kind: "in-page", url: params.url.slice(0, 160) });
        } else if (method === "Inspector.targetCrashed") {
          troubles.push({ at: Date.now() - started, kind: "the page crashed" });
        } else if (method === "Runtime.exceptionThrown") {
          troubles.push({ at: Date.now() - started, kind: "exception", text: String(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text).slice(0, 300) });
        } else if (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(params.type)) {
          troubles.push({ at: Date.now() - started, kind: "console.error", text: params.args.map((arg) => String(arg.value ?? arg.description ?? "")).join(" ").slice(0, 300) });
        }
      },
    });
    log(`browser: ${page.executable}`);
    const url = gateway.url;
    // How the App names a server in its routes: the base64url of its URL, without padding.
    const serverKey = Buffer.from(`${url}${APP_SERVER_URL}`).toString("base64url");
    const bodyText = () => page.evaluate("document.body.innerText");
    const count = async (needle) => (await bodyText()).split(needle).length - 1;
    const waitForCount = (needle, times, description) =>
      page.waitFor(`document.body.innerText.split(${JSON.stringify(needle)}).length - 1 >= ${times}`, description, 90_000);
    const send = async (message) => {
      await page.waitFor(COMPOSER, "the composer");
      await page.evaluate(`${COMPOSER}.focus()`);
      await page.type(message);
      await page.press("Enter", "Enter", 13);
    };
    const markerRuns = () => {
      const marker = path.join(stack.workspace, MARKER);
      return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0;
    };
    /** Sends a prompt that needs approval, waits for its card and presses one of its buttons. */
    const approve = async (message, decision) => {
      await page.waitFor(PENDING_COUNT + " === 0", "the previous card to go");
      await send(message);
      await page.waitFor(PENDING_COUNT + " >= 3", `the approval card for ${JSON.stringify(message)}`);
      await page.click(`${PENDING_BUTTONS}[${DECISION_BUTTON[decision]}]`);
    };
    /**
     * Opens a new session the way a user does. The App ignores the control until it has loaded its
     * server's projects, so the click is repeated until the draft's composer is up.
     */
    const openNewSession = async (where) => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await page.waitFor(NEW_SESSION, `the new-session control ${where}`);
        await page.click(NEW_SESSION);
        if (await page.waitFor(COMPOSER, `the new session's composer ${where}`, 8000).catch(() => false)) return;
      }
      throw new Error(`the App did not open a new session ${where}`);
    };

    await check("mount: the page mounts the App into #opencode-slot from this pin's build", async () => {
      await page.navigate(`${url}/`);
      await page.waitFor("window.__opencode && document.querySelector('#opencode-slot').childElementCount > 0", "the mounted App");
      const mounted = await page.evaluate("({ pinId: window.__opencode.pinId, version: window.__opencode.version, basePath: window.__opencode.basePath, iframes: document.querySelectorAll('iframe').length })");
      if (mounted.pinId !== pinId) throw new Error(`the App says pin ${mounted.pinId}`);
      // Gate I3, in the browser: the App and the runtime it talks to are one build.
      if (mounted.version !== stack.version) throw new Error(`the App is OpenCode ${mounted.version}, the runtime ${stack.version}`);
      // Patches included: under one pin id a patch can change the protocol the App bundles.
      const drift = buildDrift("the App", readJson(path.join(stack.appDir, APP_MANIFEST)), readPin(ctx, pinId));
      if (drift.length > 0) throw new Error(`${drift.join("; ")}: rebuild it with build-image --with-app`);
      if (mounted.iframes !== 0) throw new Error("the page has an iframe; the App should be mounted into the page");
      return `pin ${mounted.pinId}, OpenCode ${mounted.version}, routes under ${mounted.basePath}`;
    });

    /** The App's own "connect to a server" screen, with its password field or pairing link (gate E1). */
    const WALL = /配对链接|使用密码|服务器地址和密码|opencode pair|pairing link|Use password|server address and password/i;
    const noWall = async () => {
      const shown = await bodyText();
      const wall = WALL.exec(shown)?.[0];
      if (wall) throw new Error(`the App shows its server connection screen ("${wall}")`);
      return true;
    };

    await check("e1: the App never asks for the server password or a pairing link", async () => {
      await noWall();
      // A wall would have no composer; the user is straight in.
      await page.waitFor(NEW_SESSION, "the App's own new-session control");
      return "no connection screen, the App is usable";
    });
    let streamed;
    await check("stream: a new session's reply arrives in visible steps, through the Gateway", async () => {
      const since = gateway.requests.length;
      await openNewSession("from the home page");
      if (!(await page.evaluate("location.pathname")).startsWith("/new-session")) throw new Error("the App did not open a draft");
      // A draft takes a moment to learn its agents and models, and the App holds a prompt sent before
      // that. On this pin the hold is released as soon as the models are in, a moment before the draft's
      // agent is, and comes back as a notice to select an agent and a model: nothing is sent until Enter
      // again. A person takes longer than that to type (the pin's README has the measurement); the check
      // waits for what the App waits for, the location's providers, models and agents answered since the
      // draft opened, and a moment more.
      const catalog = ["/api/provider?", "/api/model?", "/api/agent?"];
      for (const deadline = Date.now() + 30_000; ; await sleep(100)) {
        const answered = gateway.requests.slice(since);
        if (catalog.every((route) => answered.some((request) => request.route.startsWith(route)))) break;
        if (Date.now() > deadline) throw new Error("the draft's catalog (providers, models, agents) was not asked for in 30 s");
      }
      await sleep(300);
      await send(`${TRIGGERS.stream} Show me a stream.`);
      // Watch the text grow until the reply is complete: proof of streaming, not of a reply appearing at once.
      const lengths = new Set();
      for (const deadline = Date.now() + 90_000; ; await sleep(60)) {
        lengths.add((await bodyText()).length);
        if ((await count("streaming")) >= 24) break;
        if (Date.now() > deadline) {
          // Where the page is, how it got there, what the composer holds and whether it may send: a first
          // prompt once stayed in the draft for the whole wait, with nothing sent.
          const state = await page
            .evaluate(`(() => {
              const composer = ${COMPOSER};
              const submit = document.querySelector('[data-action="composer-submit"]');
              return JSON.stringify({
                path: location.pathname,
                composer: composer?.innerText?.slice(0, 200) ?? null,
                submit: submit ? { disabled: submit.disabled, busy: submit.getAttribute("aria-busy"), label: submit.getAttribute("aria-label") } : null,
                text: document.body.innerText.slice(0, 500),
              });
            })()`)
            .catch((error) => `could not read the page: ${error.message}`);
          throw new Error(
            `the streamed reply did not complete: ${state}; it went ${JSON.stringify(navigations.slice(-6))}${troubles.length > 0 ? `; it reported ${JSON.stringify(troubles.slice(-4))}` : ""}`,
          );
        }
      }
      streamed = await page.evaluate("location.pathname");
      if (lengths.size < 4) throw new Error(`the page text took ${lengths.size} distinct length(s); nothing streamed`);
      if (!streamed.startsWith(`/server/${serverKey}/session/`)) throw new Error(`the App is at ${streamed}`);
      return `text grew through ${lengths.size} lengths; session route ${streamed.slice(0, 24)}…`;
    });

    // A session whose shell commands need approval, created the way the Gateway's side would, then
    // opened in the App as a user would reach it: by its route, or from the home list by its title.
    const viaGateway = createClient({ baseUrl: `${url}${APP_SERVER_URL}`, ticket: () => "signed-by-the-gateway" });
    const title = "e2e 审批演示";
    const created = await viaGateway.request("POST", "/api/session", {
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    });
    if (created.status !== 200) throw new Error(`POST /api/session answered ${created.status}: ${JSON.stringify(created.data)}`);
    const sessionId = created.data.data.id;
    await viaGateway.request("PATCH", `/api/session/${sessionId}`, { title });
    const sessionRoute = `/server/${serverKey}/session/${sessionId}`;
    await page.navigate(`${url}${sessionRoute}`);
    if (!(await page.waitFor(COMPOSER, "the approval session's composer", 10_000).catch(() => false))) {
      await page.navigate(`${url}/`);
      await page.click(`[...document.querySelectorAll('button')].find((el) => el.textContent.includes(${JSON.stringify(title)}))`);
      await page.waitFor(COMPOSER, "the approval session's composer from the home list");
      const reached = await page.evaluate("location.pathname");
      if (reached !== sessionRoute) throw new Error(`the App opened ${reached}, not the approval session`);
    }

    await check("permission: the card asks before a shell command, and 允许一次 runs it once", async () => {
      const before = markerRuns();
      await approve(`${TRIGGERS.shell} Run the command.`, "once");
      await waitForCount(`SMOKE_TOOL_OK ${SHELL_OUTPUT}`, 1, "the command's output in the reply");
      if (markerRuns() !== before + 1) throw new Error(`the marker has ${markerRuns()} line(s), expected ${before + 1}`);
      return "the command ran";
    });

    await check("permission: 始终允许 runs it and saves the approval for the project", async () => {
      const before = markerRuns();
      await approve(`${TRIGGERS.shell} Run it again.`, "always");
      await waitForCount(`SMOKE_TOOL_OK ${SHELL_OUTPUT}`, 2, "the second output in the reply");
      if (markerRuns() !== before + 1) throw new Error(`the marker has ${markerRuns()} line(s), expected ${before + 1}`);
      return "the command ran; the approval is in L2";
    });

    await check("permission: after 始终允许 the same command runs with no card", async () => {
      await page.waitFor(PENDING_COUNT + " === 0", "the previous card to go");
      const before = markerRuns();
      await send(`${TRIGGERS.shell} And once more.`);
      let asked = false;
      for (const deadline = Date.now() + 90_000; ; await sleep(60)) {
        asked ||= await page.evaluate(`${PENDING_COUNT} > 0`).catch(() => false);
        if ((await count(`SMOKE_TOOL_OK ${SHELL_OUTPUT}`)) >= 3) break;
        if (Date.now() > deadline) throw new Error("the third command did not complete");
      }
      if (asked) throw new Error("the card appeared again");
      if (markerRuns() !== before + 1) throw new Error(`the marker has ${markerRuns()} line(s), expected ${before + 1}`);
      return "no card, the command ran";
    });

    await check("permission: 拒绝 stops the command", async () => {
      const before = markerRuns();
      await approve(`${TRIGGERS.shellOther} Try this one.`, "reject");
      await page.waitFor(`!(${STOP_BUTTON}) && ${PENDING_COUNT} === 0`, "the session to settle after the reject");
      await sleep(300);
      if (markerRuns() !== before) throw new Error("the rejected command ran");
      return "the command did not run";
    });

    await check("interrupt: the stop button ends a streaming reply, and the session goes on", async () => {
      await page.waitFor(PENDING_COUNT + " === 0", "the previous card to go");
      await send(`${TRIGGERS.slow} Keep going for a while.`);
      await page.waitFor(`${STOP_BUTTON} && document.body.innerText.includes("tick")`, "the streamed text");
      await sleep(800);
      await page.click(STOP_BUTTON);
      await page.waitFor("/已中断|Interrupted/i.test(document.body.innerText)", "the interrupted notice");
      await page.waitFor(`!(${STOP_BUTTON})`, "the session to settle");
      await send("Say hello again.");
      await waitForCount(GREETING, 1, "a reply after the interrupt");
      return "interrupted, then a new reply";
    });

    // The event stream has no cursor (protocol note §1): a page that comes back rebuilds the conversation from
    // the session's messages and subscribes anew. That is the recovery a dropped connection gets. What the
    // page read is the proof, not what it shows: a long conversation is not all in view at once.
    await check("recover: a reload brings the conversation back from the session's messages, and a new reply streams", async () => {
      await page.waitFor(`!(${STOP_BUTTON}) && ${PENDING_COUNT} === 0`, "the session to settle");
      const history = () => page.requests.filter((request) => request.url.includes(`/api/session/${sessionId}/message`));
      const readBefore = history().length;
      const streams = () => gateway.requests.filter((request) => request.route.includes("/api/event")).length;
      const subscribed = streams();
      const greetings = await count(GREETING);
      await page.navigate(`${url}${sessionRoute}`);
      await page.waitFor(COMPOSER, "the composer after the reload");
      // The messages the page read to put the conversation back: the last reply and the earlier turns among them.
      let whole;
      for (const deadline = Date.now() + 30_000; !whole && Date.now() < deadline; await sleep(100)) {
        whole = history()
          .slice(readBefore)
          .find((request) => (request.body ?? "").includes(GREETING) && request.body.includes(`SMOKE_TOOL_OK ${SHELL_OUTPUT}`));
      }
      if (!whole) throw new Error(`after the reload the page read the session's messages ${history().length - readBefore} time(s), none with the earlier turns`);
      if ((await page.evaluate("location.pathname")) !== sessionRoute) throw new Error("the reload left the session");
      await waitForCount(GREETING, greetings, "the last reply after the reload");
      if (streams() <= subscribed) throw new Error("the page did not subscribe to the event stream again");
      await send("Say hello once more.");
      await waitForCount(GREETING, greetings + 1, "a reply streamed after the reload");
      return "the session's messages read again, the earlier turns among them; the last reply in view; a new event stream; a new reply streamed";
    });

    // A model call the Relay refuses: the turn fails, the App says so, and what it shows is the Relay's own
    // reason (protocol note §1), never the credential the runtime presented, which the f5 check looks for in
    // every answer the browser received.
    await check("failure: a reply the Relay refuses ends as a failure the page shows, and the session goes on", async () => {
      await send(`${TRIGGERS.fail} Say hello.`);
      await page.waitFor(`document.body.innerText.includes(${JSON.stringify(REFUSAL.message)})`, "the Relay's refusal on the page", 60_000);
      await page.waitFor(`!(${STOP_BUTTON})`, "the session to settle after the failure");
      await send("Say hello after the failure.");
      await waitForCount(GREETING, 3, "a reply after the failure");
      return `the page shows the Relay's reason; a new reply streamed afterwards`;
    });

    await check("basePath: under a page prefix the App routes there and a reload returns to the session", async () => {
      await page.navigate(`${url}/sandbox/42`);
      await page.waitFor("window.__opencode && document.querySelector('#opencode-slot').childElementCount > 0", "the mounted App under /sandbox/42");
      const basePath = await page.evaluate("window.__opencode.basePath");
      if (basePath !== "/sandbox/42") throw new Error(`basePath is ${basePath}`);
      await openNewSession("under /sandbox/42");
      await send("Say hello.");
      await page.waitFor(`location.pathname.startsWith("/sandbox/42/server/")`, "the App's route under the prefix");
      await waitForCount(GREETING, 1, "the reply");
      const route = await page.evaluate("location.pathname");
      await page.navigate(`${url}${route}`);
      await waitForCount(GREETING, 1, "the session after the reload");
      return `${route.slice(0, 24)}…, reload shows the same session`;
    });

    await check("iframe: the fallback page shows the standalone App in an iframe", async () => {
      await page.navigate(`${url}/?mode=iframe`);
      await page.waitFor(
        "document.querySelector('iframe')?.contentDocument?.querySelector('#root')?.childElementCount > 0",
        "the standalone App in the iframe",
      );
      const shown = await page.evaluate(
        "({ slots: document.querySelectorAll('#opencode-slot').length, title: document.querySelector('iframe').contentDocument.title })",
      );
      if (shown.slots !== 0) throw new Error("the fallback page also has a mount slot");
      if (!/opencode/i.test(shown.title)) throw new Error(`the iframe's title is ${JSON.stringify(shown.title)}`);
      return `iframe titled "${shown.title}"`;
    });

    await check("gateway: the browser reached the runtime through the Gateway alone, every request admitted and none on a route the protocol note refuses", async () => {
      // A request the browser abandoned before the runtime answered (a page that reloads or goes away
      // while the App is loading) was dropped by the Gateway on purpose, and is recorded as the client's
      // own closing, 499: it is neither refused nor a runtime that could not be reached.
      const every = gateway.requests;
      const requests = every.filter((request) => !request.dropped);
      if (requests.length < 30) throw new Error(`only ${requests.length} request(s) went through the Gateway`);
      // The mock Gateway does what pins/<pinId>/protocol.md tells a Gateway to: what the note says not to
      // forward is refused with 403, and so is every path that is not one of the API's routes. The flows
      // above having worked proves that the App needs none of it.
      if (gateway.policy !== "enforced") throw new Error("the Gateway sorted no routes: the runtime served no OpenAPI document");
      const blocked = requests.filter((request) => request.policy === "blocked");
      if (blocked.length > 0) {
        throw new Error(`the App asked for ${blocked.length} route(s) the protocol note says not to forward: ${JSON.stringify(blocked.slice(0, 3))}`);
      }
      const unknown = requests.filter((request) => request.policy === "outside");
      if (unknown.length > 0) throw new Error(`${unknown.length} request(s) were for paths that are not routes of this pin: ${JSON.stringify(unknown.slice(0, 3))}`);
      const refused = requests.filter((request) => request.status === 401 || request.status === 403 || request.status >= 500);
      if (refused.length > 0) throw new Error(`${refused.length} request(s) refused: ${JSON.stringify(refused.slice(0, 3))}`);
      if (!requests.some((request) => request.route.includes("/api/event"))) throw new Error("the event stream did not go through the Gateway");
      // What the note leaves to the control plane went through here; the real Gateway decides about each.
      const decided = [...new Set(requests.filter((request) => request.policy === "privileged").map((request) => `${request.method} ${request.route.split("?")[0]}`))];
      const gone = every.length - requests.length;
      return `${requests.length} requests, none refused, none on a route the note refuses, none outside the API${decided.length > 0 ? `; ${decided.length} on routes the control plane decides about` : ""}${gone > 0 ? `; ${gone} dropped, the browser having gone away before the runtime answered` : ""}`;
    });

    if (noEgress) {
      // Every flow above was the official App talking to a sandbox that could reach nothing but the Relay.
      await check("network: the whole run was against a sandbox with no way out of its network", async () => {
        const facts = noEgressFacts(stack.runtime, { relayPort: new URL(stack.relay.url).port });
        if (facts.attached.length !== 1 || facts.attached[0] !== stack.runtime.network || facts.internal !== "true") {
          throw new Error(`the sandbox is on ${facts.attached.join(", ") || "no network"}; ${stack.runtime.network} internal=${facts.internal}`);
        }
        if (facts.reached.length > 0) throw new Error(`from inside the sandbox these answered: ${facts.reached.join(", ")}`);
        return `the sandbox was on ${stack.runtime.network} alone, which is internal; the Relay reached at ${facts.relay}`;
      });
    }

    // Requirement F5 and §2.3: a look at the browser's own traffic, as a proxy log would show it, in both
    // directions: what the browser sent, and what the runtime's API answered.
    await check("f5: the browser's traffic shows neither the runtime's address nor a credential of the runtime", async () => {
      const requests = page.requests.filter((request) => /^https?:/.test(request.url));
      if (requests.length < 30) throw new Error(`only ${requests.length} request(s) were seen from the browser`);
      const origins = new Set(requests.map((request) => new URL(request.url).origin));
      if (origins.size !== 1) throw new Error(`the browser talked to ${[...origins].join(", ")}`);
      const direct = requests.filter((request) => request.url.startsWith(stack.runtime.baseUrl));
      if (direct.length > 0) throw new Error(`${direct.length} request(s) went straight to the runtime: ${direct[0].url}`);
      // Nor is the browser to learn where the runtime listens: every answer is searched for its address,
      // which `/api/info` used to hand out.
      const port = new URL(stack.runtime.baseUrl).port;
      const ports = [port, ...(binary ? [] : [String(DEFAULT_PORT)])];
      const address = new RegExp(String.raw`\b(?:\d{1,3}\.){3}\d{1,3}:(?:${ports.join("|")})\b`);
      const located = requests.filter((request) => address.test(request.body ?? ""));
      if (located.length > 0) throw new Error(`${located.length} answer(s) name the runtime's address: ${located[0].url}`);
      const credentials = [stack.relayKey, ...(stack.password === undefined ? [] : [stack.password])];
      const named = credentials.filter((secret) =>
        requests.some((request) => JSON.stringify(request.headers).includes(secret) || (request.body ?? "").includes(secret)),
      );
      if (named.length > 0) {
        throw new Error(`${named.length} credential(s) of the runtime ${stack.password === undefined ? "(the Relay key)" : "(the server password or the Relay key)"} were sent or received by the browser`);
      }
      // The listings that carried the Relay key before the pin's patch: the App asks for all three on load.
      const listings = page.requests.filter(
        (request) => /\/api\/(config|provider|model)\b/.test(request.url) && request.body !== undefined,
      );
      if (listings.length < 3) throw new Error(`the browser fetched ${listings.length} of the config, provider and model listings`);
      const withKey = listings.filter((request) => /"apiKey"/.test(request.body));
      if (withKey.length > 0) throw new Error(`${withKey.length} listing(s) the browser received still name an apiKey`);
      const answered = page.requests.filter((request) => request.body !== undefined && request.url.includes(`${APP_SERVER_URL}/api/`)).length;
      return `${requests.length} requests, all to ${[...origins][0]}, ${answered} API answers read, none naming the runtime's address, none with ${stack.password === undefined ? "the Relay key, and no server password exists" : "the server password or the Relay key"}`;
    });

    // What the App was offered to run a session on, in the listings it fetched: the Relay's model alone.
    // OpenCode brings providers of its own, one of which serves models that need no credential from a
    // public endpoint; the image's configuration switches them off, and the smoke's `models` check asks
    // the runtime directly. This is the same fact on the App's side of the Gateway.
    await check("models: the App's model listings hold the Relay's model alone", async () => {
      const listings = page.requests.filter((request) => /\/api\/model(\?|$)/.test(request.url) && request.body !== undefined);
      if (listings.length === 0) throw new Error("the browser fetched no model listing");
      const offered = listings.flatMap((request) => {
        let data;
        try {
          data = JSON.parse(request.body).data;
        } catch {
          // An answer that is not JSON holds no model.
          data = undefined;
        }
        return Array.isArray(data) ? data : data ? [data] : [];
      });
      const others = [...new Set(offered.filter((model) => model.providerID !== PROVIDER_ID).map((model) => `${model.providerID}/${model.id}`))];
      if (others.length > 0) throw new Error(`the App was offered ${others.length} model(s) that are not the Relay's: ${others.slice(0, 6).join(", ")}${others.length > 6 ? ", …" : ""}`);
      const relayModel = offered.find((model) => model.providerID === PROVIDER_ID);
      if (!relayModel) throw new Error("the Relay's model is in none of the listings");
      return `${listings.length} listing(s) read, each offering ${PROVIDER_ID}/${relayModel.id} alone`;
    });

    await check("e1 (again, after every flow): still no connection screen", async () => {
      await noWall();
      return "none";
    });
  } finally {
    if (page) await page.close();
    await stack.stop();
  }

  const result = {
    pinId,
    ok: checks.every((item) => item.ok),
    checks,
    browser: page?.executable,
    noEgress: noEgress || undefined,
    // Whether the mock Gateway applied the protocol note's rules, and every request with the list it is on.
    policy: gateway.policy,
    requests: gateway.requests,
    // Where the page went, document navigations and the App's own, and what the browser reported wrong.
    navigations: navigations.slice(0, 400),
    troubles: troubles.slice(0, 100),
  };
  const reportDir = path.join(ctx.buildDir, "e2e");
  fs.mkdirSync(reportDir, { recursive: true });
  const report = path.join(reportDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(report, JSON.stringify(result, null, 2));
  log(`report: ${toPosix(path.relative(ctx.repoRoot, report))}`);
  fs.rmSync(root, { recursive: true, force: true });
  appendHistory(ctx, {
    type: "e2e",
    pin: pinId,
    ok: result.ok,
    checks: checks.map((item) => `${item.ok ? "ok" : "FAIL"} ${item.name}`),
  });
  return result;
}

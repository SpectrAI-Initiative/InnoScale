import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { freePort, sleep } from "./runtime.mjs";

/** Chromium-based browsers with a DevTools endpoint, where the usual installers put them. */
const CANDIDATES = [
  ["PROGRAMFILES", "Google", "Chrome", "Application", "chrome.exe"],
  ["PROGRAMFILES(X86)", "Microsoft", "Edge", "Application", "msedge.exe"],
  ["LOCALAPPDATA", "Google", "Chrome", "Application", "chrome.exe"],
].map(([variable, ...parts]) => (process.env[variable] ? path.join(process.env[variable], ...parts) : undefined));
const UNIX = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

/** The browser to drive: the one given, or the first one installed here. */
export function findBrowser(executable) {
  if (executable) {
    if (!fs.existsSync(executable)) throw new Error(`${executable} is not a browser executable`);
    return executable;
  }
  const found = [...CANDIDATES, ...UNIX].find((candidate) => candidate && fs.existsSync(candidate));
  if (!found) {
    throw new Error("no Chromium-based browser found; pass --browser <path to chrome, msedge or chromium>");
  }
  return found;
}

/**
 * A headless Chromium driven over its DevTools protocol: enough of a browser to type into the official
 * App the way a user does, with no test framework. `evaluate` runs script in the page and returns
 * what it resolves to; `waitFor` polls until an expression holds; `requests` is every request the page
 * made, with its headers, as a proxy log would show it, each with the status it got and, for those
 * `bodies` selects (the API's by default), the body it got back. `onEvent` sees every event the browser
 * reports, with its name and parameters, for whoever wants more than the requests.
 */
export async function launchBrowser({ executable, bodies = (url) => /\/api\//.test(url), onEvent = () => {} }) {
  const browser = findBrowser(executable);
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-opencode-browser-"));
  // What the browser says while starting, for the error if it does not come up.
  let said = "";
  const child = spawn(
    browser,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--window-size=1400,900",
      // The App follows the browser's language; Chinese is what InnoScale's users see.
      "--lang=zh-CN",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  child.stderr.on("data", (part) => {
    if (said.length < 8000) said += part.toString();
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  const lastWords = said.trim().slice(-600);
  // Ends a browser that did not come up, and leaves neither it nor its profile behind.
  const abort = async (error) => {
    if (!gone()) child.kill();
    await Promise.race([exited, sleep(5_000)]);
    // On Windows the browser's own children may outlive it for a moment and hold the profile; that must
    // not hide why the launch failed.
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Left under the temporary directory.
    }
    throw error;
  };

  let target;
  for (const deadline = Date.now() + 60_000; Date.now() < deadline && !target; await sleep(200)) {
    // A browser that exits at once is not going to open anything.
    if (gone()) break;
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((item) => item.type === "page");
    } catch {
      // Not listening yet.
    }
  }
  if (!target) {
    // A browser that stays up without its DevTools port has usually lost that port to another process in
    // the moment between its being found free here and the browser binding it.
    return abort(
      gone()
        ? new Error(`${browser} exited with ${child.exitCode ?? child.signalCode} before it opened its DevTools port${lastWords ? `: ${lastWords}` : ""}`)
        : new Error(`${browser} did not open its DevTools port within 60 s${lastWords ? `: ${lastWords}` : ""}`),
    );
  }

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${browser}'s DevTools socket did not open within 10 s`)), 10_000);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`cannot reach ${browser}'s DevTools socket`));
    };
  }).catch((error) => abort(error));
  let nextId = 1;
  const pending = new Map();
  const requests = [];
  const byId = new Map();
  // The main frame's having gone over to a page, counted: what `navigate` waits for.
  let committed = 0;
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    const waiter = pending.get(data.id);
    if (waiter) {
      pending.delete(data.id);
      if (data.error) waiter.reject(new Error(data.error.message));
      else waiter.resolve(data.result);
      return;
    }
    onEvent(data.method, data.params);
    if (data.method === "Page.frameNavigated" && !data.params.frame.parentId) committed += 1;
    if (data.method === "Network.requestWillBeSent") {
      const entry = { url: data.params.request.url, method: data.params.request.method, headers: data.params.request.headers, status: undefined, body: undefined };
      requests.push(entry);
      byId.set(data.params.requestId, entry);
      return;
    }
    if (data.method === "Network.responseReceived") {
      const entry = byId.get(data.params.requestId);
      if (entry) entry.status = data.params.response.status;
      return;
    }
    if (data.method === "Network.loadingFinished") {
      const entry = byId.get(data.params.requestId);
      // The body arrives after the fact; a stream that never finishes, such as the event feed, has none to get.
      if (entry && entry.body === undefined && bodies(entry.url)) {
        send("Network.getResponseBody", { requestId: data.params.requestId }, 10_000).then(
          (result) => {
            const text = result.base64Encoded ? Buffer.from(result.body, "base64").toString("utf8") : result.body;
            entry.body = text.slice(0, 1_000_000);
          },
          () => {},
        );
      }
    }
  };
  const send = (method, params = {}, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      // A browser that goes away does not answer; nothing here should wait forever for one.
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} was not answered within ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  socket.onclose = () => {
    for (const waiter of pending.values()) waiter.reject(new Error("the browser closed its DevTools socket"));
    pending.clear();
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };

  return {
    executable: browser,
    /** Every request the page made: `{ url, method, headers, status, body }`, in order. */
    requests,
    evaluate,
    /** Navigates the page and returns once the main frame has gone over to it, sending it again when it has not. */
    navigate: async (url) => {
      // In one headless start in ten or so the browser holds its very first navigation and never sends it:
      // no socket is opened to the server, the page stays blank for as long as it is waited for, and the
      // next navigation is answered at once (measured in the fourteenth round, twice in sixteen starts; a
      // run of the browser checks failed from there on).
      for (let attempt = 1; ; attempt += 1) {
        const before = committed;
        await send("Page.navigate", { url });
        for (const deadline = Date.now() + 15_000; committed === before && Date.now() < deadline; ) await sleep(100);
        if (committed > before) return;
        if (attempt >= 3) throw new Error(`the browser did not go over to ${url} in three navigations`);
      }
    },
    /** Polls `expression` in the page every 100 ms until it is truthy, or fails with what the page shows. */
    waitFor: async (expression, description, timeoutMs = 30_000) => {
      for (const deadline = Date.now() + timeoutMs; ; await sleep(100)) {
        if (await evaluate(`Boolean(${expression})`).catch(() => false)) return true;
        if (Date.now() > deadline) {
          const shown = await evaluate("document.body?.innerText?.slice(0, 300)").catch(() => "");
          throw new Error(`timed out after ${timeoutMs} ms waiting for ${description}; the page shows: ${JSON.stringify(shown)}`);
        }
      }
    },
    /** Types into the focused element as the keyboard would, then optionally presses a key. */
    type: (text) => send("Input.insertText", { text }),
    press: async (key, code = key, keyCode = 0) => {
      const event = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
      await send("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(key === "Enter" ? { text: "\r" } : {}) });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    },
    /** Clicks the element an expression in the page resolves to. */
    click: (expression) =>
      evaluate(`(() => {
        const element = ${expression};
        if (!element) throw new Error("nothing to click");
        element.click();
        return true;
      })()`),
    close: async () => {
      // The browser's own exit is the clean one: the profile is unlocked by the time it is removed. It may
      // well close the socket without answering, so this does not wait for an answer for long.
      await Promise.race([send("Browser.close", {}, 3_000).catch(() => {}), sleep(3_000)]);
      await Promise.race([exited, sleep(5_000)]);
      socket.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([exited, sleep(5_000)]);
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}

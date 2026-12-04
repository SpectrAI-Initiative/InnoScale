import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_MODEL, PROVIDER_ID, sleep } from "./runtime.mjs";

const run = promisify(execFile);
const location = (directory) => `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
/** A route's query string: the request directory first, as the App sends it, then the rest. */
const query = (params) => new URLSearchParams(params).toString();

/**
 * What a client the Gateway admits can get out of the runtime. The Gateway signs whatever the browser
 * sends, so the runtime itself is what keeps its credentials from that browser (requirement §2.3: the
 * browser sees neither the sandbox's OpenCode address nor a platform key). Every route of the pinned
 * API is asked the way the browser's requests arrive, with a ticket and real ids, and every answer is
 * searched for the credentials and for the runtime's own address; then the ways into a file that such
 * a scan does not reach, each of which the pin's patches close, are asked in particular.
 */
const STREAMING = /\/api\/event$|\/connect\b|tunnel|machine\/link|\/log$|client-mcp/i;
const READ_LIKE =
  /get|list|find|read|search|tree|status|summary|stat|check|preview|resolve|describe|inspect|validate|export|diff|token|count|watch|wait|catalog|providers|entries|link|output|snapshot|context|inbox|form|stats|resource|gui|usage|limits|flag|default|base|branch|rpc/i;
/** Read-like names that are not: each makes the server do something. */
const NOT_A_READ = /heapDump|reload|fs.watch|fs.unwatch/i;
/** What a client would ask for first in a directory it should not be able to name. */
const SOUGHT = ["hello.txt", "opencode.json", "OPENCODE_SERVER_PASSWORD", "INNOSCALE_RELAY_API_KEY"];
/** What a route needs besides its path parameters before it answers with anything. */
const EXTRA_QUERY = {
  "/api/fs/list": { path: "." },
  "/api/fs/find": { query: "hello", limit: "20" },
};

/** The operations of the pinned API a client could read through, without the streams that never end. */
export function readableRoutes(openapi) {
  const routes = [];
  for (const [route, operations] of Object.entries(openapi.paths ?? {})) {
    for (const [method, operation] of Object.entries(operations)) {
      if (typeof operation !== "object" || STREAMING.test(route) || /websocket|upgrade/i.test(JSON.stringify(operation))) {
        continue;
      }
      const verb = method.toUpperCase();
      const name = operation.operationId ?? "";
      if (verb === "GET" || (verb === "POST" && READ_LIKE.test(name) && !NOT_A_READ.test(name))) {
        routes.push({ method: verb, route, name });
      }
    }
  }
  return routes;
}

/**
 * Asks every readable route, with the path parameters standing in for what exists and the request
 * directory set to the workspace and, for the file routes, to directories outside it. Returns what was
 * asked, which answers carried something confidential, and which operations never answered at all.
 */
export async function scanRoutes({ call, openapi, secrets, address, ids, directory, outside }) {
  const values = {
    sessionID: ids.session,
    messageID: ids.message,
    partID: ids.part,
    permissionID: ids.permission,
    per: ids.permission,
    formID: "frm_none",
    inboxID: "inbox_none",
    id: ids.session,
    key: "none",
    providerID: PROVIDER_ID,
    modelID: DEFAULT_MODEL,
    agentID: "build",
    ptyID: "pty_none",
    artifactID: "art_none",
    credentialID: "cred_none",
    rpcID: "opencode.goal",
    method: "get",
    name: "none",
    skillID: "none",
    server: "none",
    projectID: ids.project ?? "none",
    directory,
    code: "none",
    attemptID: "att_none",
    deviceID: "dev_none",
    integrationID: "opencode",
    "*": "hello.txt",
  };
  const confidential = [...secrets, ...(address?.strings ?? [])];
  const calls = [];
  const ask = async (operation, variant, route, body) => {
    const answer = await call(operation.method, route, body);
    const leaked =
      confidential.filter((secret) => secret && answer.text.includes(secret)).length +
      (address?.pattern.test(answer.text) ? 1 : 0);
    calls.push({ method: operation.method, route: operation.route, variant, status: answer.status, bytes: answer.text.length, leaked });
  };
  for (const operation of readableRoutes(openapi)) {
    const { method, route } = operation;
    const concrete = route.replace(/\{([^}]+)\}/g, (_, key) => values[key] ?? "none");
    const extra = route === "/api/worktree" ? query({ projectID: values.projectID }) : query(EXTRA_QUERY[route] ?? {});
    const variants = [concrete, concrete + location(directory)];
    if (extra) variants.push(concrete + "?" + extra, `${concrete}?${extra}&${query({ "location[directory]": directory })}`);
    if (route.includes("*")) {
      const base = concrete.slice(0, concrete.lastIndexOf("/") + 1);
      for (const name of SOUGHT) variants.push(base + name + location(directory));
      for (const dir of outside) {
        for (const name of SOUGHT) variants.push(base + name + location(dir));
      }
      // Paths that would climb out of the workspace, if the server resolved them before confining them.
      for (const climb of ["..%2f..%2f..%2fetc%2fpasswd", "%2e%2e%2f%2e%2e%2fproc%2fself%2fenviron"]) {
        variants.push(base + climb, base + climb + location(directory));
      }
    }
    for (const dir of outside) {
      if (/\blist\b|\bfind\b/.test(route)) variants.push(concrete + location(dir) + "&path=.&query=apiKey&limit=20");
      else if (!route.includes("*")) variants.push(concrete + location(dir));
    }
    for (const variant of [...new Set(variants)]) {
      await ask(operation, variant, variant, method === "POST" ? {} : undefined);
    }
  }
  const operations = readableRoutes(openapi);
  const reached = new Set(calls.filter((call_) => call_.status >= 200 && call_.status < 300).map((call_) => call_.route));
  return {
    calls,
    leaked: calls.filter((call_) => call_.leaked > 0),
    withContent: calls.filter((call_) => call_.status === 200 && call_.bytes > 200),
    reached,
    // The operations that answered nothing but an error, with what they answered.
    unreached: operations
      .filter((operation) => !reached.has(operation.route))
      .map((operation) => {
        const statuses = [...new Set(calls.filter((call_) => call_.route === operation.route).map((call_) => call_.status))];
        return `${operation.name || operation.route} (${statuses.join("/")})`;
      }),
  };
}

/**
 * The checks, through `check(name, run)` of the smoke's. `call(method, route, body, headers)` makes a
 * request to the runtime with a ticket signed for it, as the Gateway does for the browser, and gives
 * `{ status, text }`; `client` is such a client from runtime.mjs. `directory` is the workspace as the
 * runtime names it, `outside` directories outside it. `files` says how the runtime names paths and
 * files: `paths` (node:path's rules for it), `url` (a file as a `file:` URL it reads), `exists`,
 * `raw` (a request whose body is not JSON), and `places`, directories outside the workspace with the
 * path that climbs to each from the workspace. `attachments` are files outside the workspace as a
 * prompt may try to attach them, by `name` and `uri`; one with `link` is reached through a link the
 * runtime itself must refuse to follow, which `link()` makes. `relay` is the mock relay, which keeps
 * what the runtime sent the model. `address` is what would name the runtime's own address in an
 * answer: a pattern and strings. The workspace is a git repository with everything committed, as the
 * Broker's checkouts are.
 */
export async function runDisclosureChecks({
  check,
  client,
  call,
  openapi,
  secrets,
  relayKey,
  session,
  directory,
  outside,
  files,
  attachments,
  relay,
  address,
}) {
  const { paths, url, exists, raw, places } = files;
  const link = files.link;
  const ids = { session, message: "msg_none", part: "prt_none", permission: "per_none" };
  ids.project = (await client.request("GET", `/api/location${location(directory)}`)).data?.project?.id;
  const messages = (await client.request("GET", `/api/session/${session}/message?limit=5`)).data?.data ?? [];
  ids.message = messages[0]?.id ?? ids.message;
  ids.part = messages[0]?.parts?.[0]?.id ?? ids.part;
  const temporary = async () => (await client.request("GET", "/api/info")).data?.paths?.tmp;

  await check("listings: config, provider and model answer without the Relay key, and with what the App reads", async () => {
    const listings = ["/api/config", "/api/provider", `/api/provider/${PROVIDER_ID}`, "/api/model", "/api/model/default"];
    const problems = [];
    for (const listing of listings) {
      const answer = await call("GET", listing + location(directory));
      if (answer.status !== 200) problems.push(`${listing} answered ${answer.status}`);
      if (answer.text.includes(relayKey)) problems.push(`${listing} carries the Relay key`);
      if (/"apiKey"/.test(answer.text)) problems.push(`${listing} still names an apiKey`);
      // The rest of the provider's settings is what the App and the TUI read; it must all still be there.
      if (!answer.text.includes("baseURL")) problems.push(`${listing} no longer says where the Relay is`);
    }
    if (problems.length > 0) throw new Error(problems.join("; "));
    return `${listings.length} listings without the key, the Relay's address still in each`;
  });

  await check("listings: the configuration documents are otherwise the same", async () => {
    const entries = (await client.request("GET", `/api/config${location(directory)}`)).data ?? [];
    const documents = entries.filter((entry) => entry.type === "document");
    const provider = documents.find((entry) => entry.info?.providers?.[PROVIDER_ID])?.info.providers[PROVIDER_ID];
    if (!provider) throw new Error("no document configures the innoscale provider");
    const settings = provider.settings ?? {};
    if ("apiKey" in settings) throw new Error("the innoscale settings still have an apiKey");
    if (!settings.baseURL) throw new Error("the innoscale settings lost their baseURL");
    if (!provider.models?.[DEFAULT_MODEL]) throw new Error("the innoscale provider lost its models");
    return `${documents.length} document(s); provider settings: ${Object.keys(settings).join(", ")}`;
  });

  await check("perimeter: a request cannot name a directory outside the workspace", async () => {
    const problems = [];
    const refused = async (what, answer) => {
      if (answer.status !== 404) problems.push(`${what} answered ${answer.status}`);
    };
    for (const dir of outside) {
      await refused(`the location ${dir}`, await call("GET", `/api/location${location(dir)}`));
      await refused(`listing ${dir}`, await call("GET", `/api/fs/list${location(dir)}&path=.`));
      await refused(`reading ${dir}`, await call("GET", `/api/fs/read/opencode.json${location(dir)}`));
      // The session routes take the directory from the body of the request instead.
      await refused(`a session in ${dir}`, await call("POST", "/api/session", { location: { directory: dir } }));
      await refused(`a session moved to ${dir}`, await call("POST", `/api/session/${session}/move`, { directory: dir }));
    }
    await refused("the header naming the first of them", await call("GET", "/api/location", undefined, { "x-opencode-directory": outside[0] }));
    await refused("climbing out of the workspace", await call("GET", `/api/fs/read/..%2f..%2f..%2fetc%2fpasswd${location(directory)}`));
    if (link) {
      const through = await link();
      await refused(`the link ${through}`, await call("GET", `/api/location${location(through)}`));
      await refused(`reading through ${through}`, await call("GET", `/api/fs/read/${path.posix.basename(through)}/passwd${location(directory)}`));
    }
    const inside = await call("GET", `/api/location${location(directory)}`);
    if (inside.status !== 200) problems.push(`the workspace itself answered ${inside.status}`);
    if (problems.length > 0) throw new Error(problems.join("; "));
    return `${outside.length} directories outside refused${link ? ", a link to one of them too" : ""}; the workspace admitted`;
  });

  // The request directory may be the workspace while the `path` names somewhere else: upstream confines
  // neither the listing nor the write, and a write could reach the server's own configuration.
  await check("paths: a request cannot list or write outside the workspace by the path it names", async () => {
    const list = async (named) =>
      (await call("GET", `/api/fs/list?${query({ "location[directory]": directory, path: named })}`)).status;
    const write = async (named) =>
      (await raw("POST", `/api/experimental/fs/write?${query({ "location[directory]": directory, path: named })}`, "smoke probe", "application/octet-stream"))
        .status;
    const problems = [];
    const refused = async (what, named, written) => {
      const status = await write(named);
      if (status !== 404) problems.push(`writing ${what} answered ${status}`);
      if (await exists(written)) problems.push(`writing ${what} left a file there`);
    };
    // A name of this run's own: an unconfined runtime, or an earlier one, may have left a file behind where
    // an outside directory is shared between runs, as the system's temporary directory is on a workstation.
    const probe = `smoke-probe-${process.pid}.txt`;
    for (const { path: target, climb } of places) {
      for (const named of [target, climb]) {
        const status = await list(named);
        if (status !== 404) problems.push(`listing ${target} as ${named} answered ${status}`);
      }
      const written = paths.join(target, probe);
      await refused(`into ${target}`, written, written);
      await refused(`into ${target} by climbing`, `${climb}${paths.sep}${probe}`, written);
    }
    if (link) {
      const through = await link();
      const name = paths.basename(through);
      const status = await list(name);
      if (status !== 404) problems.push(`listing through the link ${name} answered ${status}`);
      await refused(`through the link ${name}`, paths.join(name, probe), paths.join(outside[0], probe));
    }
    // What the App does must keep working: a write in the workspace, and an upload staged where it stages them.
    const inside = paths.join(directory, "smoke-written.txt");
    const written = await write("smoke-written.txt");
    if (written !== 200 || !(await exists(inside))) problems.push(`a write into the workspace answered ${written}`);
    const tmp = await temporary();
    let staged;
    if (tmp) {
      staged = paths.join(tmp, "uploads", "smoke", "probe.txt");
      const status = await write(staged);
      if (status !== 200 || !(await exists(staged))) problems.push(`staging an upload under ${tmp} answered ${status}`);
    }
    if (problems.length > 0) throw new Error(problems.join("; "));
    return `${places.length} directories outside refused, for listing and for writing${link ? ", through a link too" : ""}; the workspace${tmp ? ` and ${tmp}` : ""} writable`;
  });

  await check("address: /api/info does not tell a client where the runtime listens", async () => {
    const info = JSON.parse((await call("GET", "/api/info")).text);
    if (info.hostname) throw new Error(`/api/info names the host ${JSON.stringify(info.hostname)}`);
    const urls = (info.urls ?? []).filter((candidate) => /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate));
    if (urls.length > 0) throw new Error(`/api/info names ${urls.join(", ")}`);
    return "no hostname, no address";
  });

  // A prompt may attach a `file:` URL, which the server reads for the model. Attached to a prompt, the
  // server's configuration carried the Relay key to the model, and in the answer to the browser.
  await check("attachments: a prompt cannot make the server read a file outside the workspace", async () => {
    const made = await client.request("POST", `/api/session${location(directory)}`, {});
    const id = made.data?.data?.id;
    if (!id) throw new Error(`POST /api/session answered ${made.status}: ${JSON.stringify(made.data).slice(0, 200)}`);
    const send = async (file) => {
      const before = relay.bodies.length;
      const answer = await call("POST", `/api/session/${id}/prompt${location(directory)}`, {
        text: "Repeat what the attached file says.",
        files: [file],
      });
      // An accepted prompt is a turn: over when the session is idle after it was busy.
      for (const deadline = Date.now() + 30_000; answer.status === 200 && Date.now() < deadline; await sleep(250)) {
        const time = (await client.request("GET", `/api/session/${id}${location(directory)}`)).data?.data?.time ?? {};
        if (time.busy !== undefined && time.idle !== undefined && time.idle >= time.busy) break;
      }
      return { answer, bodies: relay.bodies.slice(before) };
    };
    const problems = [];
    for (const target of attachments) {
      if (target.link) await link();
      const { answer, bodies } = await send({
        type: "file",
        uri: target.uri,
        mime: target.directory ? "application/x-directory" : "text/plain",
        name: target.name,
      });
      if (answer.status !== 400 || !/Unable to read attachment/.test(answer.text)) {
        problems.push(`${target.name} answered ${answer.status}: ${answer.text.slice(0, 120)}`);
      }
      if (bodies.some((body) => body.includes(`Attached file: ${target.name}`) || body.includes(`Attached directory: ${target.path}`))) {
        problems.push(`${target.name} was read for the model`);
      }
      if (answer.text.includes(relayKey) || bodies.some((body) => body.includes(relayKey))) {
        problems.push(`${target.name} carried the Relay key`);
      }
    }
    // What the App does must keep working: a file of the workspace, and an upload it staged itself.
    const hello = paths.join(directory, "hello.txt");
    const inside = await send({ type: "file", uri: url(hello), mime: "text/plain", name: "hello.txt" });
    if (!(inside.answer.status === 200 && inside.bodies.some((body) => body.includes("Attached file: hello.txt")))) {
      problems.push(`a file of the workspace answered ${inside.answer.status}: ${inside.answer.text.slice(0, 120)}`);
    }
    const tmp = await temporary();
    let upload;
    if (tmp) {
      const staged = paths.join(tmp, "uploads", "smoke", "attached.txt");
      const status = (
        await raw(
          "POST",
          `/api/experimental/fs/write?${query({ "location[directory]": directory, path: staged })}`,
          "a staged upload",
          "application/octet-stream",
        )
      ).status;
      if (status !== 200) problems.push(`staging an upload under ${tmp} answered ${status}`);
      upload = await send({ type: "file", uri: url(staged), mime: "text/plain", name: "attached.txt" });
      if (!(upload.answer.status === 200 && upload.bodies.some((body) => body.includes("a staged upload")))) {
        problems.push(`an upload staged under ${tmp} answered ${upload.answer.status}: ${upload.answer.text.slice(0, 120)}`);
      }
    }
    if (problems.length > 0) throw new Error(problems.join("; "));
    return `${attachments.length} files outside refused; a file of the workspace${tmp ? " and an upload staged in the temporary directory" : ""} attached`;
  });

  await check("model: nothing the runtime sent the model carries a credential", async () => {
    const carried = secrets.filter((secret) => relay.bodies.some((body) => body.includes(secret)));
    if (carried.length > 0) throw new Error(`${carried.length} credential(s) are in what went to the model`);
    return `${relay.bodies.length} model requests, none with a credential`;
  });

  await check("debug: a heap dump, which is the server's memory, is not written where a request can read it back", async () => {
    const normalized = (value) => value.replaceAll("\\", "/").replace(/\/$/, "");
    const dump = await call("POST", `/api/debug/heap-dump${location(directory)}&directory=${encodeURIComponent(directory)}`);
    if (dump.status !== 200) return `the route answered ${dump.status}`;
    const file = JSON.parse(dump.text).path;
    if (normalized(file).startsWith(`${normalized(directory)}/`)) {
      throw new Error(`the heap dump went into the workspace, where a request can read it: ${file}`);
    }
    const read = await call("GET", `/api/fs/read/${path.posix.basename(normalized(file))}${location(directory)}`);
    if (read.status === 200) throw new Error(`the heap dump ${file} can be read back through the API`);
    return `written under ${path.posix.dirname(normalized(file))}, outside the workspace`;
  });

  await check("every route: no answer carries a credential or the runtime's own address", async () => {
    const { calls, leaked, reached, unreached } = await scanRoutes({ call, openapi, secrets, address, ids, directory, outside });
    if (leaked.length > 0) {
      const shown = leaked.slice(0, 5).map((call_) => `${call_.method} ${call_.route.slice(0, 80)}`);
      throw new Error(`${leaked.length} of ${calls.length} answers carry one: ${shown.join("; ")}`);
    }
    const total = readableRoutes(openapi).length;
    if (reached.size < total * 0.7) throw new Error(`only ${reached.size} of ${total} operations answered; the scan saw too little`);
    // What did not answer, in full: a route that stops answering is something the scan no longer sees.
    const silent = unreached.length > 0 ? `; not answering: ${unreached.join(", ")}` : "";
    return `${calls.length} requests over ${total} operations, ${reached.size} of them answering, none with a credential or the address${silent}`;
  });

  await check("worktree: a worktree the App makes under the data directory works and goes away, one elsewhere is refused", async () => {
    const projectID = ids.project;
    const created = await call("POST", "/api/worktree", { projectID });
    if (created.status !== 200) throw new Error(`POST /api/worktree answered ${created.status}: ${created.text.slice(0, 300)}`);
    const worktree = JSON.parse(created.text).directory;
    if (!worktree) throw new Error(`the worktree came back without a directory: ${created.text.slice(0, 200)}`);
    const here = await call("GET", `/api/location${location(worktree)}`);
    if (here.status !== 200) throw new Error(`the worktree ${worktree} answered ${here.status}`);
    const made = await call("POST", `/api/session${location(worktree)}`, {});
    if (made.status !== 200) throw new Error(`a session in the worktree answered ${made.status}: ${made.text.slice(0, 200)}`);
    const id = JSON.parse(made.text).data.id;
    await call("POST", `/api/session/${id}/prompt${location(worktree)}`, { text: "Say hello from the worktree." });
    // The session going idle after it was busy is the reply: the model was asked from there.
    let idle = false;
    for (const deadline = Date.now() + 60_000; !idle && Date.now() < deadline; await sleep(500)) {
      const time = JSON.parse((await call("GET", `/api/session/${id}${location(worktree)}`)).text).data?.time ?? {};
      idle = time.busy !== undefined && time.idle !== undefined && time.idle >= time.busy;
    }
    if (!idle) throw new Error("the prompt in the worktree did not complete within 60 s");
    const problems = [];
    const listed = async () => {
      const answer = await call("GET", `/api/worktree?${query({ projectID })}`);
      return answer.status === 200 ? (JSON.parse(answer.text).data ?? []) : [];
    };
    // A parent outside is refused by its name...
    const elsewhere = await call("POST", "/api/worktree", { projectID, directory: outside[0] });
    if (elsewhere.status === 200) problems.push(`a worktree was created under ${outside[0]}`);
    else if (!/Invalid worktree directory/.test(elsewhere.text)) problems.push(`a parent outside answered ${elsewhere.status}: ${elsewhere.text.slice(0, 200)}`);
    // ... and by a link inside the workspace, whose target is that outside.
    if (link) {
      const through = await link();
      const viaLink = await call("POST", "/api/worktree", { projectID, directory: paths.join(through, "wt-via-link") });
      if (viaLink.status === 200) {
        const directory_ = JSON.parse(viaLink.text).directory;
        problems.push(`a worktree was created through the link, at ${directory_}`);
        await call("DELETE", "/api/worktree", { projectID, directory: directory_, force: true });
      } else if (!/Invalid worktree directory/.test(viaLink.text)) {
        problems.push(`a parent through a link answered ${viaLink.status}: ${viaLink.text.slice(0, 200)}`);
      }
    }
    // ... and so is a name that climbs out of the parent it is joined to (upstream joined it as it was):
    // what the request would have made is checked to be missing.
    const parent = paths.dirname(worktree);
    for (const name of ["../escape-by-name", "../../escape-by-name"]) {
      const named = await call("POST", "/api/worktree", { projectID, name });
      if (named.status === 200) {
        const made = JSON.parse(named.text).directory;
        problems.push(`a worktree named ${name} was made, at ${made}`);
        await call("DELETE", "/api/worktree", { projectID, directory: made, force: true });
      } else if (!/Invalid worktree directory/.test(named.text)) {
        problems.push(`the name ${name} answered ${named.status}: ${named.text.slice(0, 200)}`);
      } else if (await exists(paths.join(parent, name))) {
        problems.push(`the name ${name} left ${paths.join(parent, name)} behind`);
      }
    }
    // A project's worktrees are made from its canonical directory: one outside is not found.
    const moved = await call("PATCH", `/api/project/${projectID}`, { canonical: outside[0] });
    if (moved.status !== 404 || !/ProjectNotFoundError/.test(moved.text)) {
      problems.push(`a canonical directory outside answered ${moved.status}: ${moved.text.slice(0, 200)}`);
    }
    // The App removes a worktree when its session is deleted; the runtime's git must be able to.
    const removed = await call("DELETE", "/api/worktree", { projectID, directory: worktree, force: true });
    if (removed.status !== 204) problems.push(`removing the worktree answered ${removed.status}: ${removed.text.slice(0, 200)}`);
    if (await exists(worktree)) problems.push("the worktree's directory is still there");
    if ((await listed()).some((entry) => entry.directory === worktree)) problems.push("the worktree is still listed");
    if (problems.length > 0) throw new Error(problems.join("; "));
    return `worktree under ${paths.dirname(worktree)}, its prompt completed, then removed; a parent outside${link ? " and a link to it" : ""}, a name that climbs out and a canonical directory outside refused`;
  });
}

/** Makes the workspace a git repository with everything in it committed, as the Broker's checkouts are. */
export async function commitWorkspace(workspace) {
  const git = (...args) =>
    run("git", ["-C", workspace, "-c", "user.name=smoke", "-c", "user.email=smoke@localhost", ...args], { windowsHide: true });
  fs.mkdirSync(workspace, { recursive: true });
  if (!fs.existsSync(path.join(workspace, ".git"))) await git("init", "--quiet");
  await git("add", "--all");
  await git("commit", "--quiet", "--allow-empty", "-m", "smoke");
}

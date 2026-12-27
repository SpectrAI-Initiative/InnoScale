// Probe page for the browser run of the smoke test (scripts/opencode-smoke.sh browser).
//
// It stands in for the official OpenCode App until that build exists, and does
// what the App has to do, against OpenCode 2.4.3 through the Gateway:
//   - takes the Gateway's base as an absolute URL and the product session id,
//     and names the product session on every request with `x-innoscale-session`;
//   - reads the page's `fetch` when a request is made, so the shell's watch
//     (installed before `mount`) sees every request;
//   - reads every response to the end;
//   - opens the session it is given, follows the runtime's event stream, sends
//     prompts, answers one permission request, and interrupts.
// It is the reference implementation of the official App mount contract in docs/ops/开发说明.md,
// sections 2 and 4. No framework and no build: the smoke script copies this
// file and the manifest into apps/web/public/opencode-app/2.4.3/.
//
// Everything the browser test reads is an element with a data-probe attribute.

/** The Gateway's session header; GATEWAY.sessionHeader in the control plane. */
const SESSION_HEADER = "x-innoscale-session";

const STRINGS = {
  zh: {
    connected: "已连接",
    connecting: "正在连接…",
    reconnecting: "连接中断，一秒后重连…",
    send: "发送",
    stop: "停止",
    allow: "允许一次",
    reject: "拒绝",
    permission: "运行时要执行",
    placeholder: "问点什么…",
    failed: "失败：",
  },
  en: {
    connected: "connected",
    connecting: "connecting…",
    reconnecting: "stream lost, reconnecting in 1s…",
    send: "Send",
    stop: "Stop",
    allow: "Allow once",
    reject: "Reject",
    permission: "The runtime wants to run",
    placeholder: "Ask anything…",
    failed: "failed: ",
  },
};

export const pinId = "2.4.3";
export const version = "probe";

const STYLE = {
  root: "display:flex;flex-direction:column;height:100%;min-height:0;gap:8px;padding:8px;border:1px solid #8886;border-radius:8px;font:14px/1.5 system-ui,sans-serif",
  bar: "display:flex;gap:12px;align-items:center;font-size:12px;opacity:.85;flex-wrap:wrap",
  log: "flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:6px",
  bubble: "max-width:85%;padding:6px 10px;border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere",
  user: "align-self:flex-end;background:#4a90d81a",
  assistant: "align-self:flex-start;background:#88861a",
  tool: "align-self:flex-start;font:12px/1.4 ui-monospace,monospace;opacity:.75",
  permission: "display:flex;gap:8px;align-items:center;padding:8px;border:1px solid #c963;border-radius:8px",
  composer: "display:flex;gap:8px",
  input: "flex:1;padding:6px 8px;border:1px solid #8886;border-radius:6px;background:transparent;color:inherit",
};

/** Mounts the probe in `slot`. Returns what unmounts it; `update` follows theme and locale. */
export function mount(slot, props) {
  const root = document.createElement("div");
  root.dataset.probe = "root";
  root.dataset.stream = "connecting";
  root.dataset.ends = "0";
  root.dataset.permission = "";
  root.style.cssText = STYLE.root;
  root.innerHTML = `
    <header data-probe="bar" style="${STYLE.bar}"></header>
    <div data-probe="log" role="log" style="${STYLE.log}"></div>
    <div data-probe="permission" style="display:none;${STYLE.permission}"></div>
    <form data-probe="composer" style="${STYLE.composer}">
      <input data-probe="input" style="${STYLE.input}" autocomplete="off" />
      <button type="submit" data-probe="send"></button>
      <button type="button" data-probe="stop"></button>
    </form>`;
  slot.appendChild(root);

  const find = (name) => root.querySelector(`[data-probe="${name}"]`);
  const state = {
    base: String(props.server.url).replace(/\/+$/, ""),
    productSessionId: props.productSessionId,
    sessionId: props.sessionId,
    locale: props.locale,
    disposed: false,
    ends: 0,
    // The bubble that the next text delta belongs to.
    writing: null,
  };
  const say = (key) => (STRINGS[state.locale] ?? STRINGS.en)[key];
  // Lives as long as the mount: aborts the stream and whatever request is in flight.
  const lifetime = new AbortController();

  function render() {
    root.dataset.colorScheme = props.theme;
    root.lang = state.locale;
    find("send").textContent = say("send");
    find("stop").textContent = say("stop");
    find("input").placeholder = say("placeholder");
  }

  function status(text) {
    root.dataset.status = text;
    const bar = find("bar");
    bar.replaceChildren();
    for (const part of [`probe ${version} · OpenCode ${pinId}`, state.sessionId, text]) {
      const span = document.createElement("span");
      span.textContent = part;
      bar.append(span);
    }
  }

  function setStream(value) {
    root.dataset.stream = value;
    status(say(value === "open" ? "connected" : value));
  }

  function bubble(kind, text, style) {
    const node = document.createElement("div");
    node.dataset.probe = "message";
    node.dataset.role = kind;
    node.style.cssText = `${STYLE.bubble};${style}`;
    node.textContent = text;
    find("log").append(node);
    return node;
  }

  /**
   * The Gateway's `fetch` for this product session. `input` may be a Request
   * (that is what the App's request queue hands on), so the headers are read
   * from either side and the body travels with the Request.
   */
  function sessionFetch(input, init) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(SESSION_HEADER, state.productSessionId);
    return globalThis.fetch(new Request(input, { ...init, headers }));
  }

  /** One request to the runtime's route, answered with parsed JSON or an Error. */
  async function request(method, path, body) {
    const response = await sessionFetch(`${state.base}${path}`, {
      method,
      headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: lifetime.signal,
    });
    // Read to the end whatever the status: the shell learns that the Gateway answered from it.
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status} ${method} ${path}`);
    return text ? JSON.parse(text) : null;
  }

  function askPermission(data) {
    root.dataset.permission = data.id;
    const bar = find("permission");
    bar.replaceChildren();
    const label = document.createElement("span");
    label.style.flex = "1";
    label.textContent = `${say("permission")} ${data.action}: ${(data.resources ?? []).join(" ")}`;
    const allow = document.createElement("button");
    allow.type = "button";
    allow.dataset.probe = "allow";
    allow.textContent = say("allow");
    allow.addEventListener("click", () => {
      void request("POST", `/api/session/${encodeURIComponent(state.sessionId)}/permission/${encodeURIComponent(data.id)}/reply`, {
        decision: "once",
      }).catch(showFailure);
    });
    const reject = document.createElement("button");
    reject.type = "button";
    reject.dataset.probe = "reject";
    reject.textContent = say("reject");
    reject.addEventListener("click", () => {
      void request("POST", `/api/session/${encodeURIComponent(state.sessionId)}/permission/${encodeURIComponent(data.id)}/reply`, {
        decision: "reject",
      }).catch(showFailure);
    });
    bar.append(label, allow, reject);
    bar.style.display = "flex";
  }

  function clearPermission() {
    root.dataset.permission = "";
    const bar = find("permission");
    bar.style.display = "none";
    bar.replaceChildren();
  }

  function handle(event) {
    const data = event.data ?? {};
    if (event.type === "server.connected") return;
    // The stream is the whole runtime's; only this session's events are shown.
    if (data.sessionID !== state.sessionId) return;
    switch (event.type) {
      case "session.text.started":
        state.writing = bubble("assistant", "", STYLE.assistant);
        break;
      case "session.text.delta":
        state.writing ??= bubble("assistant", "", STYLE.assistant);
        state.writing.textContent += data.delta ?? "";
        break;
      case "session.tool.called":
        bubble("tool", `$ ${data.input?.command ?? JSON.stringify(data.input ?? {})}`, STYLE.tool);
        break;
      case "permission.asked":
        askPermission(data);
        break;
      case "permission.replied":
        clearPermission();
        break;
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        state.ends += 1;
        root.dataset.ends = String(state.ends);
        root.dataset.lastEnd = event.type;
        state.writing = null;
        break;
      default:
    }
  }

  async function connect() {
    const response = await sessionFetch(`${state.base}/api/event`, {
      headers: { accept: "text/event-stream" },
      signal: lifetime.signal,
    });
    if (!response.ok) {
      await response.text();
      throw new Error(`HTTP ${response.status} GET /api/event`);
    }
    setStream("open");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Frames end with a blank line; a line that starts with `:` is a heartbeat.
      for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        for (const line of frame.split("\n")) {
          if (line.startsWith("data:")) handle(JSON.parse(line.slice(5).trim()));
        }
      }
    }
    throw new Error("the event stream closed");
  }

  function showFailure(error) {
    status(`${say("failed")}${error instanceof Error ? error.message : String(error)}`);
  }

  async function send(text) {
    const trimmed = text.trim();
    if (!trimmed) return;
    await request("POST", `/api/session/${encodeURIComponent(state.sessionId)}/prompt`, {
      text: trimmed,
      delivery: "queue",
    });
    bubble("user", trimmed, STYLE.user);
    state.writing = null;
  }

  const onSubmit = (event) => {
    event.preventDefault();
    const input = find("input");
    void send(input.value).catch(showFailure);
    input.value = "";
  };
  const onStop = () => {
    void request("POST", `/api/session/${encodeURIComponent(state.sessionId)}/interrupt`, {}).catch(showFailure);
  };
  find("composer").addEventListener("submit", onSubmit);
  find("stop").addEventListener("click", onStop);

  render();
  status(say("connecting"));

  (async () => {
    try {
      const path = `/api/session/${encodeURIComponent(state.sessionId)}`;
      const info = await request("GET", path);
      root.dataset.title = info?.data?.title ?? "";
      // Have the runtime ask before shell commands, so the approval path can be walked.
      await request("PATCH", path, { permissions: [{ action: "shell", resource: "*", effect: "ask" }] });
      const history = await request("GET", `${path}/message?order=desc&limit=50`);
      // Newest first upstream; a transcript reads oldest first.
      for (const message of (history?.data ?? []).slice().reverse()) {
        if (message.type === "user") bubble("user", message.text ?? "", STYLE.user);
        else if (message.type === "assistant") {
          bubble("assistant", (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join(""), STYLE.assistant);
        }
      }
    } catch (error) {
      showFailure(error);
      return;
    }
    // No replay upstream: a lost stream is reopened at once, for as long as the probe is mounted.
    while (!state.disposed) {
      try {
        await connect();
      } catch (error) {
        if (state.disposed) return;
        root.dataset.stream = "reconnecting";
        status(`${say("reconnecting")} ${error instanceof Error ? error.message : String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  })();

  const dispose = () => {
    state.disposed = true;
    lifetime.abort();
    find("composer").removeEventListener("submit", onSubmit);
    find("stop").removeEventListener("click", onStop);
    root.remove();
  };
  dispose.update = (next) => {
    props = next;
    state.locale = next.locale;
    render();
  };
  return dispose;
}

const probe = { pinId, version, mount };
export default probe;

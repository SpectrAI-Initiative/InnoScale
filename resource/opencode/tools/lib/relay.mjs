import http from "node:http";

/** Markers the smoke script puts at the start of a prompt; the relay picks its script from them. */
export const TRIGGERS = {
  read: "[smoke:read]",
  // The file tools in a row: write, edit, glob, grep (see TOOL_CHAINS).
  tools: "[smoke:tools]",
  shell: "[smoke:shell]",
  // A second shell command, for a prompt that must still be asked about after an "always" reply.
  shellOther: "[smoke:shell-other]",
  // A reply that streams slowly enough for a browser test to watch it grow.
  stream: "[smoke:stream]",
  slow: "[smoke:slow]",
  env: "[smoke:env]",
  // A web fetch, for a prompt whose tool call a policy must stop before anything leaves the sandbox.
  webfetch: "[smoke:webfetch]",
  // A web search, which needs no credential of its own: a policy must stop it before the consent form.
  websearch: "[smoke:websearch]",
  // Asks the user a question (QUESTION); the answer comes back through the form routes.
  question: "[smoke:question]",
  // A model call the Relay refuses (REFUSAL): the turn must end as failed, and the runtime must report the
  // refusal without the credential it presented.
  fail: "[smoke:fail]",
};

export const SHELL_OUTPUT = "innoscale-smoke";
export const OTHER_SHELL_OUTPUT = "innoscale-other";

/** What the relay answers a chat request marked to fail: a credential it does not accept, as a Relay answers one. */
export const REFUSAL = { status: 401, message: "the smoke relay refuses this credential" };

/** The question the question tool asks, and the option the smoke answers with. */
export const QUESTION = {
  asked: "Which one?",
  // The first option is what the form's first field offers first.
  answered: "Blue",
};

/** The file the file tools work on, and what it holds after the write and after the edit. */
export const TOOLS_FILE = {
  name: "smoke-written.txt",
  written: "written by the write tool\nsecond line\n",
  edited: "written by the write tool\nsecond line, edited\n",
};
/** The file tools in the order a chain calls them. */
export const TOOLS = ["write", "edit", "glob", "grep"];

const TOOL_STEPS = {
  [TRIGGERS.read]: { tool: "read", input: { path: "hello.txt" } },
  // The command also appends to a marker file, so whether it ran is a fact on disk.
  [TRIGGERS.shell]: {
    tool: "shell",
    input: { command: `echo ${SHELL_OUTPUT} >> shell-ran.txt && echo ${SHELL_OUTPUT}` },
  },
  // A second shell command that begins with another word, so a prompt can still be asked about after "always"
  // was saved for the first one: upstream saves an approval by the command's first word ("echo *").
  [TRIGGERS.shellOther]: {
    tool: "shell",
    input: { command: `printf ${OTHER_SHELL_OUTPUT} >> shell-ran.txt && printf ${OTHER_SHELL_OUTPUT}` },
  },
  // Dumps the environment a tool process inherits, so the test can look for secrets in it.
  [TRIGGERS.env]: {
    tool: "shell",
    input: { command: "env | sort | grep -E 'OPENCODE|INNOSCALE|XDG_|HOME' || true" },
  },
  // The host does not resolve; a policy is expected to stop the call before it is made at all.
  [TRIGGERS.webfetch]: {
    tool: "webfetch",
    input: { url: "https://innoscale-smoke.invalid/page" },
  },
  [TRIGGERS.websearch]: { tool: "websearch", input: { query: "innoscale smoke" } },
  [TRIGGERS.question]: {
    tool: "question",
    input: {
      questions: [
        {
          header: "Smoke",
          question: QUESTION.asked,
          options: [
            { label: QUESTION.answered, description: "the first" },
            { label: "Red", description: "the second" },
          ],
        },
      ],
    },
  },
};

/**
 * The tool calls a prompt with the trigger makes, one per model request, until every one has run. Each
 * step of the file tools depends on the one before it, so what each returned proves the order.
 */
const TOOL_CHAINS = {
  [TRIGGERS.tools]: [
    { tool: "write", input: { path: TOOLS_FILE.name, content: TOOLS_FILE.written } },
    { tool: "edit", input: { path: TOOLS_FILE.name, oldString: "second line", newString: "second line, edited" } },
    { tool: "glob", input: { pattern: "smoke-*.txt" } },
    { tool: "grep", input: { pattern: "edited", include: "smoke-*.txt" } },
  ],
};

/**
 * A scripted, OpenAI-compatible chat-completions server that stands in for the control plane's
 * LLM Relay during smoke tests. It answers only requests that carry the relay key and records
 * every request it sees, so a test can prove where the runtime sent its model calls.
 */
export async function startRelay({ apiKey, model }) {
  const requests = [];
  const decisions = [];
  // Every chat request's body as it arrived, for a test to read what the runtime told the model.
  const bodies = [];
  // Every tool result the runtime sent back to the model, once each, with the tool its call named.
  const results = [];
  const tools = new Map();
  let calls = 0;
  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      json(response, 500, { error: { message: error.message } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://relay");
    const authorized = request.headers.authorization === `Bearer ${apiKey}`;
    requests.push({ method: request.method, path: url.pathname, authorized });
    if (!authorized) return json(response, 401, { error: { message: "invalid api key" } });
    if (request.method === "GET" && url.pathname.endsWith("/models")) {
      return json(response, 200, {
        object: "list",
        data: [{ id: model, object: "model", created: 0, owned_by: "innoscale-smoke" }],
      });
    }
    if (request.method === "POST" && url.pathname.endsWith("/chat/completions")) {
      const text = (await readBody(request)) || "{}";
      bodies.push(text);
      const body = JSON.parse(text);
      // The history comes with every request: a call is learned once, by its id, and a result recorded once.
      for (const message of body.messages ?? []) {
        for (const call of message.tool_calls ?? []) {
          if (call.id && call.function?.name) tools.set(call.id, call.function.name);
        }
        if (message.role === "tool" && !results.some((result) => result.id === message.tool_call_id)) {
          results.push({ id: message.tool_call_id, tool: tools.get(message.tool_call_id), content: messageText(message.content) });
        }
      }
      const decision = decide(body, () => `call_smoke_${++calls}`);
      decisions.push({ ...decision, tools: (body.tools ?? []).map((tool) => tool.function?.name) });
      if (decision.kind === "fail") {
        return json(response, decision.status, { error: { message: decision.message, type: "invalid_request_error", code: decision.status } });
      }
      if (body.stream) return stream(request, response, body.model, decision);
      return json(response, 200, completion(body.model, decision));
    }
    return json(response, 404, { error: { message: `unexpected ${request.method} ${url.pathname}` } });
  }

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    decisions,
    bodies,
    results,
    port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

/** The first word of the last thing the user said: the trigger a prompt started with. */
function triggerOf(messages) {
  const user = [...messages].reverse().find((message) => message.role === "user");
  return messageText(user?.content).trimStart().split(/\s/, 1)[0];
}

/** What the relay answers for one chat request; `callId` names the tool call it asks for. */
function decide(body, callId) {
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  // A tool result ends the exchange: quote it, so the test can see the tool really ran. A chain of tool
  // calls goes on with its next step until every one has run.
  if (last?.role === "tool") {
    // Only this turn's results are steps of the chain: an earlier turn of the same session may have run tools.
    const turn = messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);
    const chain = TOOL_CHAINS[triggerOf(messages)];
    const done = turn.filter((message) => message.role === "tool").length;
    if (chain && done < chain.length) return { kind: "tool", id: callId(), ...chain[done] };
    return { kind: "text", text: `SMOKE_TOOL_OK ${messageText(last.content).slice(0, 2000)}` };
  }
  // The first request of a prompt: a step on its own, or the first of a chain.
  const trigger = triggerOf(messages);
  if (trigger === TRIGGERS.fail) return { kind: "fail", ...REFUSAL };
  const step = TOOL_STEPS[trigger] ?? TOOL_CHAINS[trigger]?.[0];
  if (step) return { kind: "tool", id: callId(), ...step };
  const text = messageText([...messages].reverse().find((message) => message.role === "user")?.content).trimStart();
  if (text.startsWith(TRIGGERS.stream)) return { kind: "text", text: "streaming ".repeat(24), delayMs: 100 };
  if (text.startsWith(TRIGGERS.slow)) return { kind: "text", text: "tick ".repeat(400), delayMs: 40 };
  return { kind: "text", text: "Hello from the InnoScale mock relay." };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : (part?.text ?? "")))
    .join("");
}

function completion(model, decision) {
  return {
    id: "chatcmpl-smoke",
    object: "chat.completion",
    created: 0,
    model,
    choices: [{ index: 0, message: messageFor(decision), finish_reason: decision.kind === "tool" ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function messageFor(decision) {
  if (decision.kind === "tool") {
    return {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: decision.id,
          type: "function",
          function: { name: decision.tool, arguments: JSON.stringify(decision.input) },
        },
      ],
    };
  }
  return { role: "assistant", content: decision.text };
}

function stream(request, response, model, decision) {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (delta, finish = null) => {
    if (!response.writableEnded) response.write(`data: ${JSON.stringify(chunk(model, delta, finish))}\n\n`);
  };
  if (decision.kind === "tool") {
    send({ role: "assistant", content: null, tool_calls: [{ index: 0, id: decision.id, type: "function", function: { name: decision.tool, arguments: "" } }] });
    send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(decision.input) } }] });
    send({}, "tool_calls");
    return end();
  }
  const words = decision.text.split(/(?<= )/);
  let index = 0;
  const timer = setInterval(() => {
    // `response` reports a client that went away; the request itself is already fully read.
    if (response.destroyed || response.writableEnded) return clearInterval(timer);
    send({ content: words[index] ?? "", ...(index === 0 ? { role: "assistant" } : {}) });
    index += 1;
    if (index >= words.length) {
      clearInterval(timer);
      send({}, "stop");
      end();
    }
  }, decision.delayMs ?? 5);

  function end() {
    if (!response.writableEnded) {
      response.write("data: [DONE]\n\n");
      response.end();
    }
  }
}

function chunk(model, delta, finish) {
  return {
    id: "chatcmpl-smoke",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (part) => {
      body += part;
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

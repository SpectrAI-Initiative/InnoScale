/**
 * A scripted stand-in for the control plane's LLM Relay, for testing the image without a model.
 *
 * The runtime only ever talks to an OpenAI-compatible endpoint, so a server that answers chat
 * completions is enough to drive the real agent loop: the real plugins, the real tools, the real
 * permissions. This one takes its script from the prompt. A prompt of the form
 *
 *     [[bio]]{"steps":[{"tool":"shell","input":{"command":"..."}}, ...],"final":"..."}
 *
 * makes it ask for each step in turn, one per model request, and then answer with `final`. Anything
 * else gets a plain sentence. It records every request, so a test can prove what the runtime sent and
 * what each tool answered -- including the tool lists, which is how a test sees budget-guard remove
 * them.
 *
 * Modelled on the pin's own tools/lib/relay.mjs, which does the same for the pin's smoke tests.
 */
import http from "node:http";

export async function startRelay({ apiKey, model }) {
  const requests = [];
  const bodies = [];
  const results = [];
  const toolLists = [];
  const rawTools = [];
  const systemPrompts = [];
  const tools = new Map();
  let calls = 0;

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => json(response, 500, { error: { message: error.message } }));
  });
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address();

  async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://relay");
    const authorized = request.headers.authorization === `Bearer ${apiKey}`;
    requests.push({ method: request.method, path: url.pathname, authorized });
    if (!authorized) return json(response, 401, { error: { message: "invalid api key" } });
    if (request.method === "GET" && url.pathname.endsWith("/models")) {
      return json(response, 200, {
        object: "list",
        data: [{ id: model, object: "model", created: 0, owned_by: "innoscale-test" }],
      });
    }
    if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return json(response, 404, { error: { message: `unexpected ${request.method} ${url.pathname}` } });
    }
    const text = (await readBody(request)) || "{}";
    bodies.push(text);
    const body = JSON.parse(text);
    // The runtime sends the whole history every time; learn each call once and each result once.
    for (const message of body.messages ?? []) {
      for (const call of message.tool_calls ?? []) {
        if (call.id && call.function?.name) tools.set(call.id, call.function.name);
      }
      if (message.role === "tool" && !results.some((result) => result.id === message.tool_call_id)) {
        results.push({
          id: message.tool_call_id,
          tool: tools.get(message.tool_call_id),
          content: textOf(message.content),
        });
      }
    }
    toolLists.push((body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean));
    rawTools.push(body.tools ?? []);
    const system = (body.messages ?? []).filter((message) => message.role === "system").map((m) => textOf(m.content));
    if (system.length) systemPrompts.push(system.join("\n"));

    const decision = decide(body, () => `call_test_${++calls}`);
    if (decision.kind === "fail") {
      return json(response, decision.status, { error: { message: decision.message } });
    }
    if (body.stream) return stream(response, body.model, decision);
    return json(response, 200, completion(body.model, decision));
  }

  return {
    url: `http://RELAY_HOST:${port}/v1`,
    port,
    requests,
    bodies,
    results,
    toolLists,
    rawTools,
    systemPrompts,
    /** Every result the named tool returned, in order. */
    resultsOf: (tool) => results.filter((result) => result.tool === tool).map((result) => result.content),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

/**
 * The script a prompt carries, or nothing when it carries none.
 *
 * The marker is looked for anywhere in the last thing the user said, not only at its start: a prompt
 * handed to a subagent reaches it with text of upstream's own in front ("You are a subagent spawned
 * by another session..."), so a script at the start of what the caller wrote is no longer at the
 * start of the message.
 */
function scriptOf(messages) {
  const user = [...messages].reverse().find((message) => message.role === "user");
  const text = textOf(user?.content);
  const at = text.indexOf("[[bio]]");
  if (at === -1) return undefined;
  const rest = text.slice(at + "[[bio]]".length);
  // The script is one JSON object; anything upstream appended after it is not part of it.
  for (let end = rest.length; end > 0; end -= 1) {
    if (rest[end - 1] !== "}") continue;
    try {
      return JSON.parse(rest.slice(0, end));
    } catch {
      /* not the end of the object; keep looking left */
    }
  }
  return undefined;
}

function decide(body, callId) {
  const messages = body.messages ?? [];
  const script = scriptOf(messages);
  if (!script) return { kind: "text", text: "Hello from the InnoScale test relay." };
  // Steps already taken in this turn: the tool results since the last thing the user said.
  const turn = messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);
  const done = turn.filter((message) => message.role === "tool").length;
  const step = script.steps?.[done];
  // A step the budget guard has taken the tool away for cannot be asked for: the request would name a
  // tool that is not in the list, which a real model could not do either. Answer with text instead.
  const offered = new Set((body.tools ?? []).map((tool) => tool.function?.name));
  if (step && offered.size > 0 && !offered.has(step.tool)) {
    return { kind: "text", text: `TOOL_UNAVAILABLE ${step.tool}` };
  }
  if (step) return { kind: "tool", id: callId(), ...step };
  return { kind: "text", text: script.final ?? "DONE" };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("");
}

function completion(model, decision) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message: messageFor(decision),
        finish_reason: decision.kind === "tool" ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function messageFor(decision) {
  if (decision.kind !== "tool") return { role: "assistant", content: decision.text };
  return {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: decision.id, type: "function", function: { name: decision.tool, arguments: JSON.stringify(decision.input) } },
    ],
  };
}

function stream(response, model, decision) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const send = (delta, finish = null) => {
    if (!response.writableEnded) response.write(`data: ${JSON.stringify(chunk(model, delta, finish))}\n\n`);
  };
  const end = () => {
    if (!response.writableEnded) {
      response.write("data: [DONE]\n\n");
      response.end();
    }
  };
  if (decision.kind === "tool") {
    send({
      role: "assistant",
      content: null,
      tool_calls: [{ index: 0, id: decision.id, type: "function", function: { name: decision.tool, arguments: "" } }],
    });
    send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(decision.input) } }] });
    send({}, "tool_calls");
    return end();
  }
  send({ role: "assistant", content: decision.text });
  send({}, "stop");
  return end();
}

function chunk(model, delta, finish) {
  return {
    id: "chatcmpl-test",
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
    request.on("data", (part) => (body += part));
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

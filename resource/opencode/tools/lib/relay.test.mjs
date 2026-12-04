import { QUESTION, REFUSAL, TOOLS, TOOLS_FILE, TRIGGERS, startRelay } from "./relay.mjs";
import { describe, expect, it } from "vitest";

/** A relay to talk to: `ask` sends a chat request, as the runtime does, and returns the answer. */
async function relay() {
  const started = await startRelay({ apiKey: "relay-key", model: "smoke-model" });
  const ask = async (messages, authorized = true) => {
    const response = await fetch(`${started.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorized ? { authorization: "Bearer relay-key" } : {}) },
      body: JSON.stringify({ model: "smoke-model", messages }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { started, ask };
}
const user = (content) => ({ role: "user", content });
const tool = (id, name, input) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(input) } }] });
const result = (id, content) => ({ role: "tool", tool_call_id: id, content });
const callOf = (answer) => answer.body.choices?.[0]?.message?.tool_calls?.[0]?.function;
const textOf = (answer) => answer.body.choices?.[0]?.message?.content;

describe("the mock relay", () => {
  it("answers only requests that carry the key, and lists the model", async () => {
    const { started, ask } = await relay();
    try {
      expect((await ask([user("hi")], false)).status).toBe(401);
      const models = await (await fetch(`${started.url}/models`, { headers: { authorization: "Bearer relay-key" } })).json();
      expect(models.data.map((model) => model.id)).toEqual(["smoke-model"]);
      expect(textOf(await ask([user("Say hello.")]))).toContain("InnoScale mock relay");
    } finally {
      await started.close();
    }
  });

  it("makes the tool call a prompt's trigger names, and quotes the result back", async () => {
    const { started, ask } = await relay();
    try {
      const prompt = user(`${TRIGGERS.read} Read hello.txt.`);
      const call = callOf(await ask([prompt]));
      expect(call).toMatchObject({ name: "read" });
      expect(JSON.parse(call.arguments)).toEqual({ path: "hello.txt" });
      const end = await ask([prompt, tool("call_a", "read", {}), result("call_a", "hello from the file")]);
      expect(textOf(end)).toBe("SMOKE_TOOL_OK hello from the file");
      expect(started.results).toEqual([{ id: "call_a", tool: "read", content: "hello from the file" }]);
      // The question the smoke answers is the one the question tool asks.
      const question = JSON.parse(callOf(await ask([user(`${TRIGGERS.question} Ask me.`)])).arguments);
      expect(question.questions[0]).toMatchObject({ question: QUESTION.asked });
      expect(question.questions[0].options[0].label).toBe(QUESTION.answered);
      expect(callOf(await ask([user(`${TRIGGERS.websearch} Look it up.`)])).name).toBe("websearch");
    } finally {
      await started.close();
    }
  });

  it("refuses a chat request its prompt's trigger marks to fail, as a Relay refuses a credential", async () => {
    const { started, ask } = await relay();
    try {
      const answer = await ask([user(`${TRIGGERS.fail} Say hello.`)]);
      expect(answer.status).toBe(REFUSAL.status);
      expect(answer.body.error.message).toBe(REFUSAL.message);
      // Authorized: the refusal is the relay's script, not a key it did not get.
      expect(started.requests.at(-1)).toMatchObject({ authorized: true });
      expect(started.decisions.at(-1).kind).toBe("fail");
    } finally {
      await started.close();
    }
  });

  it("runs the file tools one step per request, counting this turn's results only", async () => {
    const { started, ask } = await relay();
    try {
      const prompt = user(`${TRIGGERS.tools} Use the file tools.`);
      // The session has run a tool in an earlier turn: that is not a step of this chain.
      const earlier = [user(`${TRIGGERS.read} Read hello.txt.`), tool("call_0", "read", {}), result("call_0", "hello"), user("Thanks.")];
      const names = [];
      const history = [...earlier, prompt];
      for (const name of TOOLS) {
        const call = callOf(await ask(history));
        expect(call.name, name).toBe(name);
        names.push(call.name);
        history.push(tool(`call_${names.length}`, call.name, JSON.parse(call.arguments)), result(`call_${names.length}`, `${name} ran`));
      }
      expect(textOf(await ask(history))).toMatch(/^SMOKE_TOOL_OK grep ran$/);
      // What each step asked for: the write and the edit name the same file.
      const asked = history.filter((message) => message.role === "assistant").slice(1).map((message) => JSON.parse(message.tool_calls[0].function.arguments));
      expect(asked[0]).toEqual({ path: TOOLS_FILE.name, content: TOOLS_FILE.written });
      expect(asked[1].path).toBe(TOOLS_FILE.name);
      // Every result once, each with the tool its call named.
      expect(started.results.map((item) => [item.tool, item.content])).toEqual([
        ["read", "hello"],
        ...TOOLS.map((name) => [name, `${name} ran`]),
      ]);
    } finally {
      await started.close();
    }
  });
});

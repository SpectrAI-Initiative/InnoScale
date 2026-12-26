import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt, buildProgressNarrationSection } from "./agent-prompts";

describe("buildAgentSystemPrompt", () => {
  it("prefers the generic Kubernetes Job workflow without cluster-specific defaults", () => {
    const prompt = buildAgentSystemPrompt("/tmp/workspace");

    expect(prompt).toContain("prepareK8sJob");
    expect(prompt).toContain("runK8sJob");
    expect(prompt).toContain("prefer prepareK8sJob first");
    expect(prompt).not.toMatch(/A3 cluster|Ascend|MetaX|Muxi|沐曦/);
  });

  // The Hub key lives in the control plane and is refused entry to a sandbox by
  // name: assertRuntimeEnvAllowed() rejects anything ending in _API_KEY. So a
  // prompt that tells the model to read SCP_HUB_API_KEY cannot work in any
  // configuration -- it asks for a variable the Broker will never send, and the
  // code the model then writes dies on a KeyError. This prompt said exactly that
  // for as long as it existed, which is what the Hub 401s were.
  //
  // Four places tell a model how to reach the Hub: the image's skill library,
  // the image's AGENTS.md, the rewriter in skill-prompt.ts, and this prompt. The
  // first three each fail loudly when the key appears -- a build assertion, an
  // image gate, and a test. This is the fourth.
  it("sends the model to the proxy, never to a Hub key the sandbox cannot have", () => {
    // The SCP rules only appear once there are skills to call, so the catalogue
    // is what brings that section into the prompt at all.
    const withSkills = buildAgentSystemPrompt("/tmp/workspace", [
      { slug: "pubchem-smiles-search", name: "PubChem SMILES search", description: null },
    ]);

    expect(withSkills).toContain("INNOSCALE_SCP_BASE_URL");
    expect(withSkills).toContain("INNOSCALE_RELAY_API_KEY");
    expect(withSkills).not.toContain("SCP_HUB_API_KEY");
    expect(withSkills).not.toContain("SCP-HUB-API-KEY");
    expect(withSkills).not.toContain("scp.intern-ai.org.cn");

    // And no other shape of this prompt may reintroduce them.
    for (const prompt of [
      buildAgentSystemPrompt("/tmp/workspace"),
      buildAgentSystemPrompt("/tmp/workspace", []),
      buildAgentSystemPrompt("/tmp/workspace", undefined, { noTools: true }),
    ]) {
      expect(prompt).not.toContain("SCP_HUB_API_KEY");
      expect(prompt).not.toContain("SCP-HUB-API-KEY");
      expect(prompt).not.toContain("scp.intern-ai.org.cn");
    }
  });
});

describe("buildProgressNarrationSection", () => {
  it("asks for step-by-step narration that names the skills used", () => {
    const section = buildProgressNarrationSection("en");

    expect(section).toContain("## Progress Narration");
    expect(section).toContain("Before each tool call");
    expect(section).toMatch(/name it explicitly/);
    expect(section).toContain("same language as the user's message");
  });

  it.each(["zh", "zh-CN", "ZH"])("requires Simplified Chinese when the UI locale is %s", (locale) => {
    const section = buildProgressNarrationSection(locale);

    expect(section).toContain("Simplified Chinese");
    expect(section).toContain("even when the user's message is in English");
    expect(section).not.toContain("same language as the user's message");
  });

  it("falls back to matching the user's language when no locale is given", () => {
    expect(buildProgressNarrationSection()).toContain("same language as the user's message");
  });
});


/**
 * The skill library is data we do not control: its rows were written when every
 * skill carried the SCP Hub credential itself. These tests pin the one place a
 * stored skill becomes a prompt, so a row cannot put a Hub key, a Hub host or a
 * request for either in front of the model.
 */

import { describe, expect, it } from "vitest";

import { buildSkillSystemPrompt } from "./skill-prompt";
import type { Skill } from "@/types";

function skill(systemPrompt: string): Skill {
  return {
    id: "skill_1",
    workspaceId: null,
    name: "Test skill",
    slug: "test-skill",
    description: null,
    systemPrompt,
    steps: null,
    allowedTools: null,
    parameters: null,
    isEnabled: true,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
  };
}

const build = (prompt: string) => buildSkillSystemPrompt(skill(prompt), "/workspace", {});

describe("buildSkillSystemPrompt and the SCP Hub", () => {
  it("turns the key placeholder into the sandbox's own bearer credential", () => {
    const out = build('headers={"SCP-HUB-API-KEY": "<YOUR_SCP_HUB_API_KEY>"}');
    expect(out).toContain('"Bearer " + os.environ["INNOSCALE_RELAY_API_KEY"]');
    expect(out).toContain('"Authorization"');
    expect(out).not.toContain("SCP_HUB_API_KEY");
    expect(out).not.toContain("SCP-HUB-API-KEY");
  });

  it("replaces a stored lookup of the Hub key", () => {
    const out = build('headers={"SCP-HUB-API-KEY": os.environ["SCP_HUB_API_KEY"]}');
    expect(out).toContain('"Bearer " + os.environ["INNOSCALE_RELAY_API_KEY"]');
    expect(out).not.toContain("SCP_HUB_API_KEY");
  });

  it("keeps the Bearer scheme, which the proxy requires", () => {
    // Without the scheme the proxy answers 401 and every skill looks broken.
    const out = build('headers={"SCP-HUB-API-KEY": "<YOUR_SCP_HUB_API_KEY>"}');
    expect(out).toMatch(/"Authorization":\s*"Bearer " \+ os\.environ\["INNOSCALE_RELAY_API_KEY"\]/);
  });

  it("sends a quoted Hub URL to the proxy instead", () => {
    const out = build('url = "https://scp.intern-ai.org.cn/api/v1/mcp/2/DrugSDA-Tool"');
    expect(out).toContain('os.environ["INNOSCALE_SCP_BASE_URL"] + "/mcp/2/DrugSDA-Tool"');
    expect(out).not.toContain("scp.intern-ai.org.cn");
  });

  it("leaves no bare Hub host even outside code", () => {
    const out = build("See https://scp.intern-ai.org.cn/api/v1/mcp/4/Origene-ChEMBL for details.");
    expect(out).not.toContain("scp.intern-ai.org.cn");
  });

  it("handles the other placeholder spelling the library uses", () => {
    const out = build('client = Client(url, "<your-api-key>")');
    expect(out).toContain('"Bearer " + os.environ["INNOSCALE_RELAY_API_KEY"]');
    expect(out).not.toContain("<your-api-key>");
  });

  it("leaves a skill that never mentions the Hub alone", () => {
    const out = build("Summarise the paper the user names.");
    expect(out).toContain("Summarise the paper the user names.");
  });
});

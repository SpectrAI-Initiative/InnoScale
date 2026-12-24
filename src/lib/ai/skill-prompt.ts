import type { Skill } from "@/types";

/**
 * Sanitize a user-provided parameter value to prevent prompt injection.
 * Removes control characters and trims excessive length.
 */
function sanitizeParamValue(value: string): string {
  // Strip control characters (keep \n \r \t; remove \x0B vertical tab, \x0C form feed, C1 controls, and others)
  return value
    // Stripping the control characters is what this line is for, so the
    // rule has nothing useful to say about it.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "")
    .slice(0, 10_000); // limit length
}

/**
 * Build a complete system prompt for executing a skill.
 * Combines the skill's custom system prompt, step instructions,
 * tool restrictions, and injected parameter values.
 */
export function buildSkillSystemPrompt(
  skill: Skill,
  cwd: string,
  paramValues: Record<string, string>
): string {
  // 1. Inject parameter values into the system prompt
  let resolvedPrompt = skill.systemPrompt;
  if (skill.parameters) {
    for (const param of skill.parameters) {
      const raw = paramValues[param.name] ?? param.defaultValue ?? "";
      const value = sanitizeParamValue(raw);
      resolvedPrompt = resolvedPrompt.replaceAll(`{{${param.name}}}`, value);
    }
  }

  // 1b. Point the skill at the SCP proxy. Stored skills were written when each
  // one carried the Hub credential itself, so they still ask for a key and still
  // name the Hub directly. Both are rewritten here, at the only place a stored
  // skill becomes a prompt, because the library is data we do not control: the
  // sandbox authenticates with the credential the Broker gave it, and the Hub key
  // never leaves the control plane.
  // The header this lands in becomes `Authorization`, which needs the scheme:
  // without "Bearer " the proxy rejects the call.
  const sandboxCredential = '"Bearer " + os.environ["INNOSCALE_RELAY_API_KEY"]';
  for (const placeholder of ["<YOUR_SCP_HUB_API_KEY>", "<your-api-key>"]) {
    if (!resolvedPrompt.includes(placeholder)) continue;
    // Quoted forms first, so no invalid nested quotes are left behind.
    resolvedPrompt = resolvedPrompt
      .replaceAll(`"${placeholder}"`, sandboxCredential)
      .replaceAll(`'${placeholder}'`, sandboxCredential)
      .replaceAll(placeholder, sandboxCredential);
  }
  resolvedPrompt = resolvedPrompt
    .replaceAll('os.environ["SCP_HUB_API_KEY"]', sandboxCredential)
    .replaceAll("os.environ['SCP_HUB_API_KEY']", sandboxCredential)
    .replaceAll("SCP-HUB-API-KEY", "Authorization")
    .replaceAll(
      '"https://scp.intern-ai.org.cn/api/v1',
      'os.environ["INNOSCALE_SCP_BASE_URL"] + "',
    )
    .replaceAll("https://scp.intern-ai.org.cn/api/v1", "${INNOSCALE_SCP_BASE_URL}");

  // 2. Build step instructions if present
  let stepsBlock = "";
  if (skill.steps && skill.steps.length > 0) {
    const stepLines = [...skill.steps]
      .sort((a, b) => a.order - b.order)
      .map((step) => {
        let line = `Step ${step.order}: ${step.instruction}`;
        if (step.toolHint) line += ` (use the "${step.toolHint}" tool)`;
        // Also inject parameters into step instructions
        if (skill.parameters) {
          for (const param of skill.parameters) {
            const raw =
              paramValues[param.name] ?? param.defaultValue ?? "";
            const value = sanitizeParamValue(raw);
            line = line.replaceAll(`{{${param.name}}}`, value);
          }
        }
        return line;
      })
      .join("\n");

    stepsBlock = `\n\n## Execution Steps\nFollow these steps in order:\n${stepLines}`;
  }

  // 3. Tool restriction notice
  let toolNotice = "";
  if (skill.allowedTools && skill.allowedTools.length > 0) {
    toolNotice = `\n\n## Tool Restrictions\nYou may ONLY use these tools: ${skill.allowedTools.join(", ")}. Do NOT use any other tools.`;
  }

  return `You are an expert software engineer working in the user's workspace at: ${cwd}

## Skill: ${skill.name}
${skill.description || ""}

${resolvedPrompt}${stepsBlock}${toolNotice}

Respond in the same language as the user's message.`;
}

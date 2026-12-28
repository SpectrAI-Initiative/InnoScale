// Applied at the model boundary, so both interactive and queued prompts get
// the same policy without changing user text, history, or OpenCode events.
const SCOPE = "The workspace is shared across conversations. Answer self-contained questions directly. Do not explore directories or look for task files by default. Only access files relevant to the current request: its attachments, outputs of this conversation, or explicitly referenced project files. Never inspect unrelated files, secrets or internal configuration.";

function plainText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.some(p => p?.type !== "text" || typeof p.text !== "string")) return null;
  return content.map(p => p.text).join("\n");
}

export function applyConversationScope(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.messages) || !Array.isArray(body.tools) || !body.tools.length) return false;
  const messages = body.messages;
  const user = [...messages].reverse().find(m => m?.role === "user");
  if (!user) return false;
  const text = plainText(user.content)?.trim() ?? "";
  // A literal reply or an explicit no-tools request needs no file capability.
  // Don't infer that an open-ended task ("only reply with the file contents")
  // is a literal reply, or strip tools from a multimodal attachment request.
  const direct = /^(?:请)?(?:只(?:需|要)?|仅(?:需)?)?(?:回复|回答|输出|返回)[:：\s]*[“"'「]?[a-z0-9_-]{1,80}[”"'」]?[。.!！]?$/i.test(text)
    || /^(?:please )?(?:reply|respond|answer)(?: only)?(?: with)?[:\s]+["']?[a-z0-9_-]{1,80}["']?[.!]?$/i.test(text)
    || /(?:不要|禁止|无需|不|别)(?:再)?(?:使用|调用|用)(?:任何|外部)?工具|\b(?:no tools|(?:do not|don't|without) (?:use|using|call|calling) (?:any )?tools)\b/i.test(text);
  if (direct) {
    delete body.tools;
    delete body.tool_choice;
    delete body.parallel_tool_calls;
  }
  const note = direct ? SCOPE + " No tools are available. Respond directly in the requested format." : SCOPE;
  const system = messages.find(m => m?.role === "system");
  if (typeof system?.content === "string") system.content += "\n\n" + note;
  else if (Array.isArray(system?.content)) system.content.push({ type: "text", text: note });
  else messages.unshift({ role: "system", content: note });
  return true;
}

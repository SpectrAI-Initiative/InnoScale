import type { UIMessage } from "ai";

const ATTACHMENT_PATH = /^\.attachments\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/(?!\.{1,2}$)[^/\\\u0000-\u001f]+$/i;

export function readWorkspaceAttachments(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== "object" || !("workspaceAttachments" in metadata)) return [];
  const paths = metadata.workspaceAttachments;
  if (!Array.isArray(paths)) return [];
  return [...new Set(paths.filter((path): path is string =>
    typeof path === "string" && ATTACHMENT_PATH.test(path) && !/[\r\n]/.test(path),
  ))];
}

/** Keep attachment paths available to workspace tools without displaying them as user text. */
export function withWorkspaceAttachmentContext(message: UIMessage): UIMessage {
  if (message.role !== "user") return message;
  const paths = readWorkspaceAttachments(message.metadata);
  if (!paths.length) return message;

  return {
    ...message,
    parts: [...(message.parts ?? []), {
      type: "text",
      text: `Files attached by the user (paths relative to the workspace):\n${paths.map(path => JSON.stringify(path)).join("\n")}`,
    }],
  };
}

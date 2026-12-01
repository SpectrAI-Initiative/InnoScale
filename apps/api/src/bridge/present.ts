/**
 * Presentation shims that let the unchanged InnoScale chat UI render OpenCode
 * tool calls with the cards it already has (bash, readFile, writeFile).
 */
const LEGACY_TOOL_NAMES: Record<string, string> = {
  read: "readFile",
  write: "writeFile",
  shell: "bash",
};

export function presentToolName(name: string): string {
  return LEGACY_TOOL_NAMES[name] ?? name;
}

/** OpenCode tool results carry model-facing text as a list of content parts. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

export function formatError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as { name?: unknown; message?: unknown; data?: { message?: unknown } };
    if (typeof record.message === "string" && record.message) return record.message;
    if (record.data && typeof record.data.message === "string") return record.data.message;
    if (typeof record.name === "string" && record.name) return record.name;
    try {
      return JSON.stringify(error);
    } catch {
      return "Unknown error";
    }
  }
  return String(error);
}

function numberOf(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Output shape the legacy cards expect for the tools that have one. */
export function presentToolOutput(
  name: string,
  input: Record<string, unknown>,
  content: unknown,
  metadata: unknown,
): unknown {
  const text = contentText(content);
  const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : undefined;
  const filePath = typeof input.filePath === "string" ? input.filePath : "";

  switch (name) {
    case "shell":
      return { stdout: text, stderr: "", exitCode: numberOf(meta?.exit, 0) };
    case "read":
      return { path: filePath, content: text };
    case "write":
      return {
        path: filePath,
        bytesWritten: Buffer.byteLength(typeof input.content === "string" ? input.content : "", "utf8"),
      };
    case "grep":
      return { matches: text || "No matches found" };
    case "edit":
    case "patch":
      return { path: filePath, summary: text };
    default:
      return meta ? { output: text, metadata: meta } : { output: text };
  }
}

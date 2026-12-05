/** Display adapter: reads file paths the agent already put on tool inputs. */
export interface ConclusionFile {
  path: string;
  name: string;
}

const CONCLUSION_EXT = /\.(md|markdown|html?|pptx|docx|xlsx|pdf|png|jpe?g|csv)$/i;

function filePathFromInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const value = (input as { filePath?: unknown }).filePath;
  return typeof value === "string" && value.trim() ? value : null;
}

export function conclusionFilesFromToolInputs(inputs: unknown[]): ConclusionFile[] {
  const seen = new Set<string>();
  const files: ConclusionFile[] = [];

  for (const input of inputs) {
    const path = filePathFromInput(input);
    if (!path || seen.has(path) || !CONCLUSION_EXT.test(path)) continue;
    seen.add(path);
    const name = path.split(/[/\\]/).pop() || path;
    files.push({ path, name });
  }

  return files;
}

/** Prefer the successful tool result, which contains the server-resolved file path. */
export function conclusionFilesFromToolParts(parts: unknown[]): ConclusionFile[] {
  const paths = parts.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const { type, state, input, output, toolName } = part as {
      type?: string; state?: string; input?: unknown; output?: unknown; toolName?: string;
    };
    if (state !== "output-available") return [];
    if (type !== "tool-writeFile" && !(type === "dynamic-tool" && toolName === "writeFile")) return [];
    const result = output as { success?: boolean; path?: unknown } | undefined;
    if (result?.success === false) return [];
    return [{ filePath: typeof result?.path === "string" ? result.path : filePathFromInput(input) }];
  });
  return conclusionFilesFromToolInputs(paths);
}

export function resolveWorkspacePreviewPath(workspacePath: string, path: string): string {
  if (/^(?:\/|[a-z]:[/\\]|\\\\)/i.test(path)) return path;
  const separator = /^[a-z]:|^\\/i.test(workspacePath) ? "\\" : "/";
  return workspacePath.replace(/[/\\]+$/, "") + separator + path.replace(/[/\\]/g, separator);
}

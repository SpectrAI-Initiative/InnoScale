/**
 * Prompt attachments reach the runtime inline: the browser reads the file and
 * puts it in the prompt body as a `data:` URL, so OpenCode decodes it into the
 * *message* and the model can see it, but nothing lands in the sandbox's
 * filesystem. Every tool the agent is told to reach for — `read`, `glob`, and
 * the bio harness's zoom/grid/pdffig helpers — takes a path, so a prompt that
 * names its attachments ("the two .gb files", "images/01-….png") cannot be
 * answered until the bytes are on disk next to the session's working directory.
 *
 * These helpers turn the body's `files[]` into files to stage; the Gateway
 * writes them through the Broker and leaves `files[]` in place, so the model
 * still receives images as vision input.
 */

/** Where staged attachments land, relative to the session's workspace directory. */
export const ATTACHMENT_DIRECTORY = "input";
/** A name may carry folders ("images/01.png"), but not a whole tree. */
const MAX_PATH_SEGMENTS = 4;
const MAX_SEGMENT_LENGTH = 96;

export interface PromptAttachment {
  /** Path relative to the session's workspace directory, e.g. `input/images/01.png`. */
  relativePath: string;
  bytes: Buffer;
}

/**
 * Decode a `data:` URL. Only base64 payloads are decoded: a percent-encoded
 * one is rare from the browser and decoding it wrong would corrupt the file.
 */
export function decodeDataUrl(uri: string): Buffer | null {
  if (!/^data:/i.test(uri)) return null;
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  const meta = uri.slice("data:".length, comma);
  if (!/(^|;)base64$/i.test(meta)) return null;
  const payload = uri.slice(comma + 1).trim();
  if (!payload) return null;
  const bytes = Buffer.from(payload, "base64");
  // Buffer.from ignores anything that is not base64, so a decode that shrinks
  // to nothing means the payload was not base64 at all.
  return bytes.length > 0 ? bytes : null;
}

/**
 * Turn an attachment's name into a path inside ATTACHMENT_DIRECTORY, or null
 * when nothing safe is left of it. `..` is refused rather than stripped: a name
 * that tries to climb out is not a name this should guess at.
 */
export function stagedPathFor(name: unknown): string | null {
  if (typeof name !== "string" || !name) return null;
  const segments = name
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  if (!segments.length || segments.length > MAX_PATH_SEGMENTS) return null;
  const safe: string[] = [];
  for (const segment of segments) {
    if (segment === "..") return null;
    // Drive letters, control characters and the separators a path cannot hold.
    // Stripping the control characters out of a filename is this line's whole
    // purpose, so the rule has nothing useful to say about it.
    // eslint-disable-next-line no-control-regex
    const cleaned = segment.replace(/[\u0000-\u001f\u007f:*?"<>|]/g, "").trim();
    if (!cleaned || cleaned === "." || cleaned.length > MAX_SEGMENT_LENGTH) return null;
    safe.push(cleaned);
  }
  return [ATTACHMENT_DIRECTORY, ...safe].join("/");
}

/**
 * Read the attachments a prompt body carries. Anything that is not an inline
 * base64 `data:` URL is left for the runtime to handle as it does today.
 */
export function promptAttachments(body: unknown): PromptAttachment[] {
  const files = (body as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return [];
  const staged: PromptAttachment[] = [];
  const taken = new Set<string>();
  for (const entry of files) {
    const uri = (entry as { uri?: unknown } | null)?.uri;
    if (typeof uri !== "string") continue;
    const relativePath = stagedPathFor((entry as { name?: unknown }).name);
    if (!relativePath || taken.has(relativePath)) continue;
    const bytes = decodeDataUrl(uri);
    if (!bytes) continue;
    taken.add(relativePath);
    staged.push({ relativePath, bytes });
  }
  return staged;
}

/**
 * Tell the model where the files went. Without this the agent only learns the
 * paths by guessing, and the message it was given names them in the user's
 * own words.
 */
export function withAttachmentNote(text: unknown, paths: string[]): string {
  const note = `[attachments] Saved in the working directory: ${paths.map((p) => `./${p}`).join(", ")}`;
  return typeof text === "string" && text ? `${text}\n\n${note}` : note;
}

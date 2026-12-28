import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Converts agent-generated .pptx files to PDF with LibreOffice so the browser
 * preview panel can render them (browsers cannot display OOXML presentations).
 *
 * Conversion is expensive (~2-5s), so results are cached on disk keyed by the
 * source path + mtime + size. In-process promise de-duplication stops two
 * simultaneous preview requests for the same file from running soffice twice.
 */

export interface PptxPreviewOptions {
  /** soffice binary. Overridable in tests. */
  soffice?: string;
  /** Where converted PDFs are cached. Defaults to a temp dir. */
  cacheDir?: string;
  /** Conversion timeout, ms. Defaults to 60s. */
  timeoutMs?: number;
}

const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), "innoscale-pptx-preview");
const DEFAULT_TIMEOUT_MS = 60_000;

const inFlight = new Map<string, Promise<string>>();

async function cacheKey(source: string): Promise<string> {
  let stamp = "";
  try {
    const stat = await fs.stat(source);
    stamp = `${stat.size}:${stat.mtimeMs}`;
  } catch {
    stamp = "unknown";
  }
  return createHash("sha256").update(`${source}\0${stamp}`).digest("hex").slice(0, 24);
}

/**
 * Returns the path to a cached PDF for `source`, converting it if needed.
 * Throws if soffice is missing or conversion fails; callers map that to a
 * clear error + download fallback in the UI.
 */
export async function pptxToPdf(source: string, options: PptxPreviewOptions = {}): Promise<string> {
  const soffice = options.soffice ?? "soffice";
  const cacheDir = options.cacheDir ?? DEFAULT_CACHE_DIR;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const key = await cacheKey(source);
  const target = path.join(cacheDir, `${key}.pdf`);

  try {
    await fs.access(target);
    return target;
  } catch {
    // not cached — convert below
  }

  const existing = inFlight.get(key);
  if (existing) return existing;

  const task = (async () => {
    await fs.mkdir(cacheDir, { recursive: true });
    // soffice writes `<basename>.pdf` into --outdir. Use an isolated profile so
    // concurrent conversions never fight over the default LibreOffice profile.
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "lo-pptx-"));
    const profileDir = path.join(workDir, "profile");
    try {
      await execFileAsync(
        soffice,
        [
          `-env:UserInstallation=file://${profileDir}`,
          "--headless",
          "--convert-to",
          "pdf:impress_pdf_Export",
          "--outdir",
          workDir,
          source,
        ],
        {
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          // The runtime user (uid 999) cannot write to /app/.cache; point
          // dconf/fontconfig caches at the writable temp work dir so Chinese
          // fonts resolve instead of falling back to tofu.
          env: { ...process.env, HOME: workDir, XDG_CACHE_HOME: workDir },
        },
      );

      const base = path.basename(source, path.extname(source));
      const produced = path.join(workDir, `${base}.pdf`);
      let buffer: Buffer;
      try {
        buffer = await fs.readFile(produced);
      } catch {
        // Some LibreOffice builds lowercase or alter the name; fall back to
        // the single .pdf in the work dir.
        const entries = await fs.readdir(workDir);
        const pdf = entries.find((name) => name.toLowerCase().endsWith(".pdf"));
        if (!pdf) throw new Error("LibreOffice produced no PDF");
        buffer = await fs.readFile(path.join(workDir, pdf));
      }
      // Write atomically so a reader never sees a partial PDF.
      const tmpTarget = `${target}.${process.pid}.tmp`;
      await fs.writeFile(tmpTarget, buffer);
      await fs.rename(tmpTarget, target);
      return target;
    } finally {
      inFlight.delete(key);
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  })();

  inFlight.set(key, task);
  return task;
}

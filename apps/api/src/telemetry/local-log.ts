import { promises as fs } from "node:fs";
import path from "node:path";
import type { TelemetryEvent } from "./types";

export interface LocalLogOptions {
  logDir: string;
  maxMb?: number;
  now?: () => Date;
}

export interface LocalTelemetryLog {
  append(events: TelemetryEvent[]): Promise<void>;
}

const FILE_PREFIX = "events-";
const FILE_SUFFIX = ".jsonl";

function dateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Lightweight append-only daily JSONL writer for local inspection/audit.
 * Deletes oldest `events-YYYY-MM-DD.jsonl` files when total size exceeds `maxMb`.
 */
export function createLocalTelemetryLog(options: LocalLogOptions): LocalTelemetryLog {
  const maxBytes = Math.max(1, options.maxMb ?? 512) * 1024 * 1024;
  const now = options.now ?? (() => new Date());

  return {
    async append(events: TelemetryEvent[]): Promise<void> {
      if (events.length === 0) return;

      await fs.mkdir(options.logDir, { recursive: true });
      const currentName = `${FILE_PREFIX}${dateKey(now())}${FILE_SUFFIX}`;
      const targetPath = path.join(options.logDir, currentName);
      const lines = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
      await fs.appendFile(targetPath, lines, "utf8");

      const entries = await fs.readdir(options.logDir, { withFileTypes: true });
      const files: Array<{ name: string; fullPath: string; size: number }> = [];
      let totalSize = 0;

      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.startsWith(FILE_PREFIX) || !entry.name.endsWith(FILE_SUFFIX)) continue;
        const fullPath = path.join(options.logDir, entry.name);
        try {
          const stat = await fs.stat(fullPath);
          files.push({ name: entry.name, fullPath, size: stat.size });
          totalSize += stat.size;
        } catch {
          // File may have been rotated/removed concurrently.
        }
      }

      if (totalSize <= maxBytes) return;

      files.sort((a, b) => a.name.localeCompare(b.name));
      for (const file of files) {
        if (totalSize <= maxBytes) break;
        if (file.name === currentName && files.some((f) => f.name !== currentName)) {
          continue;
        }
        try {
          await fs.unlink(file.fullPath);
          totalSize -= file.size;
        } catch {
          // Ignore races on cleanup.
        }
      }
    },
  };
}

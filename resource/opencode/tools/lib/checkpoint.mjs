import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The L2 database a runtime keeps in its data directory (requirement §7.3). Everything OpenCode writes about
 * a sandbox, its sessions, their messages and parts and the approvals a user saved with "always", is in one
 * SQLite file under `<XDG_DATA_HOME>/opencode/`; the image and `pin.mjs smoke` both point XDG_DATA_HOME at
 * `<data directory>/data`. So a checkpoint of the data directory, taken while the sandbox is stopped, is a
 * checkpoint of the whole sandbox, and restoring it on an AGS pod or a CVM gives the same sessions back.
 */
export const DATABASE_FILE = "opencode.db";

/** The database under the data directory a runtime was given, on this machine's side of the mount. */
export function databasePath(dataDirectory) {
  return path.join(dataDirectory, "data", "opencode", DATABASE_FILE);
}

/**
 * Reads the database without touching it: every table with its row count, and the saved approvals a
 * restored sandbox should still honor. The file and its WAL are copied first, because opening a database
 * can change it, and a checkpoint must stay exactly what the Broker took.
 */
export function inspectDatabase(file) {
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist`);
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-opencode-l2-"));
  try {
    // A stopped runtime may leave these beside the database; they are part of the checkpoint too.
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(file + suffix)) fs.copyFileSync(file + suffix, path.join(copy, DATABASE_FILE + suffix));
    }
    const db = new DatabaseSync(path.join(copy, DATABASE_FILE));
    try {
      const tables = {};
      const names = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      for (const { name } of names) {
        tables[name] = db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get().count;
      }
      const permissions = tables.permission
        ? db.prepare("SELECT action, resource FROM permission ORDER BY action, resource").all()
        : [];
      const bytes = ["", "-wal", "-shm"].reduce(
        (sum, suffix) => sum + (fs.existsSync(path.join(copy, DATABASE_FILE + suffix)) ? fs.statSync(path.join(copy, DATABASE_FILE + suffix)).size : 0),
        0,
      );
      return { file, bytes, tables, permissions };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

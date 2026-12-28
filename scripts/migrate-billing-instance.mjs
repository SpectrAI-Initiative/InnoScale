import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";

const argv = process.argv.slice(2);
const init = argv.length === 1 && argv[0] === "--init";
const copy = argv.length === 2 && argv.includes("--copy") && argv.includes("--source-writes-paused");
assert(init || copy, "Pass --init, or --copy --source-writes-paused after pausing every source billing writer");

function connection(raw) {
  assert(raw, "Set DATABASE_URL and BILLING_DATABASE_URL");
  const url = new URL(raw);
  assert(url.protocol === "mysql:" && url.hostname && url.pathname.length > 1, "Expected a MySQL database URL");
  const options = {
    host: url.hostname, port: Number(url.port || 3306), database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, timezone: "Z",
    ...(url.searchParams.get("ssl") === "true" ? { ssl: { rejectUnauthorized: true } } : {}),
  };
  return { endpoint: options.host + ":" + options.port, options };
}

const from = connection(process.env.DATABASE_URL);
const to = connection(process.env.BILLING_DATABASE_URL);
assert.notEqual(from.endpoint, to.endpoint, "Expected independent MySQL endpoints");

const tables = [
  ["billing_subjects", "business_user_id"],
  ["billing_accounts", "user_id"],
  ["billing_ledger", "id"],
  ["billing_period_grants", "id"],
  ["billing_reservations", "id"],
  ["user_access_keys", "user_id"],
  ["user_model_api_keys", "user_id"],
];
const batchSize = 500;
const target = await mysql.createConnection(to.options);
try {
  const [[targetServer]] = await target.query("SELECT @@server_uuid AS id");
  assert(targetServer.id, "Target did not report its MySQL server identity");
  const source = await mysql.createConnection(from.options);
  try {
    const [[sourceServer]] = await source.query("SELECT @@server_uuid AS id");
    assert(sourceServer.id && sourceServer.id !== targetServer.id, "Endpoints share the same MySQL instance");

    if (init) {
      const { readdir } = await import("node:fs/promises");
      const dir = new URL("../drizzle-billing/", import.meta.url);
      const files = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
      for (const name of files) {
        const ddl = await readFile(new URL(name, dir), "utf8");
        const statements = ddl.replaceAll("--> statement-breakpoint", "\n").split(";\n")
          .map((text) => text.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").replace(/;\s*$/, "").trim())
          .filter(Boolean);
        for (const statement of statements) {
          try {
            await target.query(statement);
          } catch (error) {
            // --init runs every file again; a column an earlier run added is already there.
            if (error?.code === "ER_DUP_FIELDNAME") continue;
            throw error;
          }
        }
      }
      console.log(`Dedicated billing schema initialized (${files.join(", ")})`);
    } else {
      await source.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await source.query("START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT");
      const [[live]] = await source.query("SELECT COUNT(*) AS total FROM billing_reservations WHERE status='reserved'");
      assert.equal(Number(live.total), 0, "Finish or reconcile live reservations before cutting over");
      await target.beginTransaction();
      for (const [table] of tables) {
        const [[{ total }]] = await target.query(`SELECT COUNT(*) AS total FROM \`${table}\``);
        assert.equal(Number(total), 0, "Destination must be initialized and empty");
      }
      const copied = [];
      for (const [table, key] of tables) {
        const keyOrder = `CAST(\`${key}\` AS BINARY)`;
        const sourceSelect = table === "billing_subjects"
          ? "SELECT id AS business_user_id FROM users"
          : `SELECT * FROM \`${table}\``;
        let cursor = null;
        let count = 0;
        const expected = createHash("sha256");
        let columns = [];
        while (true) {
          const [rows] = await source.execute(
            `SELECT * FROM (${sourceSelect}) AS src ${cursor === null ? "" : `WHERE ${keyOrder} > CAST(? AS BINARY)`} ORDER BY ${keyOrder} LIMIT ${batchSize}`,
            cursor === null ? [] : [cursor],
          );
          if (!rows.length) break;
          columns = Object.keys(rows[0]).sort();
          assert(columns.every(column => /^[a-z_]+$/.test(column)));
          const values = rows.map(row => columns.map(column => row[column]));
          for (const row of values) expected.update(JSON.stringify(row) + "\n");
          await target.query(`INSERT INTO \`${table}\` (${columns.map(column => `\`${column}\``).join(",")}) VALUES ?`, [values]);
          cursor = rows.at(-1)[key];
          count += rows.length;
        }
        const actual = createHash("sha256");
        let checked = 0;
        let last = null;
        while (true) {
          const [rows] = await target.execute(
            `SELECT * FROM \`${table}\` ${last === null ? "" : `WHERE ${keyOrder} > CAST(? AS BINARY)`} ORDER BY ${keyOrder} LIMIT ${batchSize}`,
            last === null ? [] : [last],
          );
          if (!rows.length) break;
          for (const row of rows) actual.update(JSON.stringify(columns.map(column => row[column])) + "\n");
          checked += rows.length;
          last = rows.at(-1)[key];
        }
        assert.equal(checked, count, `Row count mismatch for ${table}`);
        assert.equal(actual.digest("hex"), expected.digest("hex"), `Data mismatch for ${table}`);
        copied.push({ table, rows: count });
      }
      await target.commit();
      await source.commit();
      console.table(copied);
    }
  } finally {
    await source.end();
  }
} finally {
  await target.end();
}

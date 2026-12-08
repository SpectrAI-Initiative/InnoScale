/**
 * Temporarily set a user's Credit balance to 0 for billing_rejected acceptance.
 *
 *   docker cp env/zero-balance.cjs innoscale-api-1:/tmp/zero-balance.cjs
 *   docker exec innoscale-api-1 node /tmp/zero-balance.cjs --user <id> --zero
 *   docker exec innoscale-api-1 node /tmp/zero-balance.cjs --user <id> --restore <n>
 */
const { createRequire } = require("node:module");
const requireFromApi = createRequire("/app/apps/api/package.json");
const mysql = requireFromApi("mysql2/promise");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}
function has(flag) {
  return process.argv.includes(flag);
}

(async () => {
  const userId = arg("--user") || process.env.ACCEPT_USER_ID;
  if (!userId) {
    console.error("usage: node zero-balance.cjs --user <userId> (--zero | --restore <n> | --show)");
    process.exit(2);
  }

  const url = process.env.BILLING_DATABASE_URL;
  if (!url) {
    console.error("BILLING_DATABASE_URL missing");
    process.exit(2);
  }

  const conn = await mysql.createConnection(url);
  try {
    const [rows] = await conn.query(
      "SELECT user_id, balance_credits, reserved_credits FROM billing_accounts WHERE user_id = ? LIMIT 1",
      [userId],
    );
    if (!rows.length) {
      console.log(JSON.stringify({ ok: false, error: "no billing_accounts row", userId }));
      process.exitCode = 1;
      return;
    }
    const before = Number(rows[0].balance_credits);
    if (has("--show")) {
      console.log(JSON.stringify({
        ok: true,
        userId,
        balanceCredits: before,
        reservedCredits: Number(rows[0].reserved_credits),
      }));
      return;
    }
    if (has("--zero")) {
      await conn.query(
        "UPDATE billing_accounts SET balance_credits = 0, updated_at = ? WHERE user_id = ?",
        [new Date().toISOString(), userId],
      );
      console.log(JSON.stringify({ ok: true, action: "zero", userId, before, after: 0 }));
      return;
    }
    const restore = arg("--restore");
    if (restore != null) {
      const n = Number(restore);
      if (!Number.isSafeInteger(n) || n < 0) throw new Error("restore must be a non-negative integer");
      await conn.query(
        "UPDATE billing_accounts SET balance_credits = ?, updated_at = ? WHERE user_id = ?",
        [n, new Date().toISOString(), userId],
      );
      console.log(JSON.stringify({ ok: true, action: "restore", userId, before, after: n }));
      return;
    }
    console.error("pass --zero, --restore <n>, or --show");
    process.exitCode = 2;
  } finally {
    await conn.end();
  }
})().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

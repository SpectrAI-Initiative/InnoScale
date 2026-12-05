#!/usr/bin/env node
/**
 * Verify a mysql:// DATABASE_URL is reachable with the configured credentials.
 * Node twin of assert-mysql-url.py for hosts without a real Python on PATH
 * (Windows Store python stubs return exit 9009).
 */
import { createConnection } from "mysql2/promise";

function usage() {
  console.error("usage: assert-mysql-url.mjs mysql://user:pass@host:port/db");
  process.exit(2);
}

function parseMysqlUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed.startsWith("mysql://")) {
    throw new Error("DATABASE_URL must start with mysql://");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, "").split("?")[0] ?? "");
  const user = decodeURIComponent(parsed.username || "");
  const password = decodeURIComponent(parsed.password || "");
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 3306;
  if (!host || !database) {
    throw new Error("DATABASE_URL is missing host or database name");
  }
  if (!user || !database) {
    throw new Error("DATABASE_URL is missing user or database name");
  }
  return { host, port, user, password, database };
}

async function main() {
  if (process.argv.length !== 3) usage();
  let cfg;
  try {
    cfg = parseMysqlUrl(process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  try {
    const conn = await createConnection({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      connectTimeout: 10_000,
    });
    await conn.query("SELECT 1");
    await conn.end();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `MySQL check failed for ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}: ${detail}`,
    );
    process.exit(1);
  }

  console.log(`[ok] MySQL ready: ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}`);
}

await main();

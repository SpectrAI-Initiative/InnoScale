#!/usr/bin/env python3
"""Verify a mysql:// DATABASE_URL is reachable with the configured credentials."""
from __future__ import annotations

import sys
from urllib.parse import unquote, urlparse


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: assert-mysql-url.py mysql://user:pass@host:port/db", file=sys.stderr)
        return 2
    raw = sys.argv[1].strip()
    if not raw.startswith("mysql://"):
        print("DATABASE_URL must start with mysql://", file=sys.stderr)
        return 1
    parsed = urlparse(raw)
    if not parsed.hostname or not parsed.path or parsed.path == "/":
        print("DATABASE_URL is missing host or database name", file=sys.stderr)
        return 1
    host = parsed.hostname
    port = parsed.port or 3306
    user = unquote(parsed.username or "")
    password = unquote(parsed.password or "")
    database = unquote(parsed.path.lstrip("/").split("?", 1)[0])
    if not user or not database:
        print("DATABASE_URL is missing user or database name", file=sys.stderr)
        return 1
    try:
        import pymysql
    except ImportError:
        import subprocess

        subprocess.check_call([sys.executable, "-m", "pip", "install", "pymysql", "-q"])
        import pymysql
    try:
        conn = pymysql.connect(
            host=host,
            port=port,
            user=user,
            password=password,
            database=database,
            connect_timeout=10,
            read_timeout=10,
            write_timeout=10,
        )
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchone()
        conn.close()
    except Exception as exc:
        print(f"MySQL check failed for {user}@{host}:{port}/{database}: {exc}", file=sys.stderr)
        return 1
    print(f"[ok] MySQL ready: {user}@{host}:{port}/{database}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

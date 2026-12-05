#!/usr/bin/env python3
"""Backfill per-user TokenHub maas API keys into the billing DB.

Requires:
  BILLING_DATABASE_URL or DATABASE_URL
  AUTH_SECRET (>=32 chars, same as app)
  TOKENHUB_SECRET_ID / TOKENHUB_SECRET_KEY (CAM with TokenHub permission)
  optional TOKENHUB_REGION (default ap-guangzhou)
  optional TOKENHUB_API_KEY_QUOTA (default 200)

Quota note: TokenHub defaults to 200 API keys per main account per region.
Coding Plan / Token Plan keys are outside that cap.
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import json
import os
import sys
from pathlib import Path

import mysql.connector
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from tencentcloud.common import credential
from tencentcloud.common.exception.tencent_cloud_sdk_exception import TencentCloudSDKException
from tencentcloud.common.profile.client_profile import ClientProfile
from tencentcloud.common.profile.http_profile import HttpProfile
from tencentcloud.tokenhub.v20260322 import models, tokenhub_client

DEFAULT_QUOTA = 200
DEFAULT_REGION = "ap-guangzhou"


def load_dotenv(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip())


def parse_mysql_url(url: str):
    # mysql://user:pass@host:port/db
    assert url.startswith("mysql://"), url
    rest = url[len("mysql://") :]
    creds, hostpart = rest.split("@", 1)
    user, password = creds.split(":", 1)
    from urllib.parse import unquote

    user, password = unquote(user), unquote(password)
    hostport, database = hostpart.split("/", 1)
    database = database.split("?", 1)[0]
    if ":" in hostport:
        host, port = hostport.split(":", 1)
        port = int(port)
    else:
        host, port = hostport, 3306
    return {
        "host": host,
        "port": port,
        "user": user,
        "password": password,
        "database": database,
    }


def encryption_key(auth_secret: str) -> bytes:
    # Must match src/lib/billing/secret-crypto.ts purpose "model-api-key".
    return hashlib.sha256(f"billing-model-api-key:{auth_secret}".encode()).digest()


def encrypt_secret(token: str, user_id: str, auth_secret: str) -> str:
    iv = os.urandom(12)
    aes = AESGCM(encryption_key(auth_secret))
    body = aes.encrypt(iv, token.encode(), user_id.encode())
    # Node encrypts as iv || tag || ciphertext; AESGCM.encrypt returns ciphertext||tag
    ciphertext, tag = body[:-16], body[-16:]
    return base64.urlsafe_b64encode(iv + tag + ciphertext).decode().rstrip("=")


def mask_prefix(secret: str) -> str:
    if len(secret) <= 10:
        return secret[:4]
    return f"{secret[:5]}…{secret[-4:]}"


def cam_cred():
    sid = (os.environ.get("TOKENHUB_SECRET_ID") or os.environ.get("TENCENTCLOUD_SECRET_ID") or "").strip()
    skey = (os.environ.get("TOKENHUB_SECRET_KEY") or os.environ.get("TENCENTCLOUD_SECRET_KEY") or "").strip()
    if not sid or not skey:
        csv_path = Path.home() / "Desktop" / "SecretKey.csv"
        if csv_path.is_file():
            row = list(csv.DictReader(csv_path.open(encoding="utf-8-sig")))[0]
            sid = (row.get("SecretId") or list(row.values())[0]).strip()
            skey = (row.get("SecretKey") or list(row.values())[1]).strip()
    if not sid or not skey:
        raise SystemExit("Set TOKENHUB_SECRET_ID/TOKENHUB_SECRET_KEY (CAM) or place SecretKey.csv on Desktop")
    return credential.Credential(sid, skey)


def tokenhub(region: str):
    return tokenhub_client.TokenhubClient(
        cam_cred(),
        region,
        ClientProfile(httpProfile=HttpProfile(endpoint="tokenhub.tencentcloudapi.com")),
    )


def list_total(cli) -> int:
    req = models.DescribeApiKeyListRequest()
    req.from_json_string(json.dumps({"Platform": "maas", "Offset": 0, "Limit": 1}))
    return int(cli.DescribeApiKeyList(req).TotalCount or 0)


def create_key(cli, name: str, remark: str):
    req = models.CreateApiKeyRequest()
    req.from_json_string(
        json.dumps(
            {
                "ApiKeyName": name,
                "Platform": "maas",
                "BindType": "all",
                "Status": "enable",
                "Remark": remark,
            }
        )
    )
    created = cli.CreateApiKey(req)
    dreq = models.DescribeApiKeyRequest()
    dreq.from_json_string(json.dumps({"Platform": "maas", "ApiKeyId": created.ApiKeyId}))
    detail = cli.DescribeApiKey(dreq)
    if not (detail.ApiKey or "").startswith("sk-"):
        raise RuntimeError("DescribeApiKey did not return plaintext sk-")
    return created.ApiKeyId, detail.ApiKey


def ensure_schema(conn):
    ddl = (Path(__file__).resolve().parents[1] / "drizzle-billing" / "0001_user_model_api_keys.sql").read_text(
        encoding="utf-8"
    )
    cur = conn.cursor()
    # Detect whether billing_subjects exists (dedicated billing DB).
    cur.execute(
        "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'billing_subjects'"
    )
    has_subjects = cur.fetchone()[0] > 0
    if has_subjects:
        for statement in [s.strip() for s in ddl.split(";\n") if s.strip()]:
            cur.execute(statement)
    else:
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS `user_model_api_keys` (
              `user_id` varchar(191) NOT NULL,
              `provider` varchar(40) NOT NULL DEFAULT 'tokenhub',
              `api_key_id` varchar(128) NOT NULL,
              `encrypted_secret` longtext NOT NULL,
              `prefix` varchar(24) NOT NULL,
              `region` varchar(32) NOT NULL,
              `status` varchar(24) NOT NULL DEFAULT 'enable',
              `created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
              `updated_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
              CONSTRAINT `user_model_api_keys_user_id` PRIMARY KEY(`user_id`),
              CONSTRAINT `user_model_api_keys_api_key_id_idx` UNIQUE(`api_key_id`)
            )
            """
        )
    conn.commit()
    cur.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--limit", type=int, default=0, help="Max new keys to create (0 = no extra cap)")
    args = parser.parse_args()

    root = Path(__file__).resolve().parents[1]
    load_dotenv(root / ".env.docker.local")
    load_dotenv(root / ".env.local")

    auth_secret = (os.environ.get("AUTH_SECRET") or "").strip()
    if len(auth_secret) < 32:
        raise SystemExit("AUTH_SECRET must be set and at least 32 characters")

    db_url = (os.environ.get("BILLING_DATABASE_URL") or os.environ.get("DATABASE_URL") or "").strip()
    if not db_url or db_url.startswith("ssm:"):
        raise SystemExit("Set materialized BILLING_DATABASE_URL or DATABASE_URL")

    region = (os.environ.get("TOKENHUB_REGION") or DEFAULT_REGION).strip()
    quota = int(os.environ.get("TOKENHUB_API_KEY_QUOTA") or DEFAULT_QUOTA)

    cli = tokenhub(region)
    used = list_total(cli)
    print(json.dumps({"region": region, "used": used, "quota": quota}, ensure_ascii=False))
    if used >= quota:
        raise SystemExit(f"TokenHub quota already exhausted ({used}/{quota})")

    conn = mysql.connector.connect(**parse_mysql_url(db_url))
    ensure_schema(conn)
    cur = conn.cursor(dictionary=True)

    # Prefer billing subjects; fall back to business users when sharing one DB.
    cur.execute(
        "SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'billing_subjects'"
    )
    if cur.fetchone()["c"]:
        cur.execute("SELECT business_user_id AS user_id FROM billing_subjects ORDER BY business_user_id")
    else:
        cur.execute("SELECT id AS user_id FROM users ORDER BY id")
    users = [row["user_id"] for row in cur.fetchall()]

    created = 0
    skipped = 0
    for user_id in users:
        cur.execute("SELECT api_key_id FROM user_model_api_keys WHERE user_id = %s", (user_id,))
        if cur.fetchone():
            skipped += 1
            continue
        if args.limit and created >= args.limit:
            break
        if used + created >= quota:
            raise SystemExit(f"Stopping before exceeding TokenHub quota ({used + created}/{quota})")
        name = f"innoscale-{''.join(ch for ch in user_id if ch.isalnum() or ch in '-_')[:40]}"[:64]
        if args.dry_run:
            print(json.dumps({"dryRun": True, "userId": user_id, "name": name}, ensure_ascii=False))
            created += 1
            continue
        try:
            api_key_id, secret = create_key(cli, name, f"InnoScale user {user_id}")
        except TencentCloudSDKException as exc:
            raise SystemExit(f"CreateApiKey failed for {user_id}: {exc}") from exc
        prefix = mask_prefix(secret)
        encrypted = encrypt_secret(secret, user_id, auth_secret)
        cur.execute(
            """
            INSERT INTO user_model_api_keys
              (user_id, provider, api_key_id, encrypted_secret, prefix, region, status)
            VALUES (%s, 'tokenhub', %s, %s, %s, %s, 'enable')
            """,
            (user_id, api_key_id, encrypted, prefix, region),
        )
        conn.commit()
        created += 1
        print(json.dumps({"userId": user_id, "apiKeyId": api_key_id, "prefix": prefix}, ensure_ascii=False))

    print(json.dumps({"created": created, "skipped": skipped, "users": len(users)}, ensure_ascii=False))
    cur.close()
    conn.close()


if __name__ == "__main__":
    main()

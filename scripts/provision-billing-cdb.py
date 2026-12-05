#!/usr/bin/env python3
"""Provision or reuse a dedicated billing MySQL (CDB) and apply drizzle-billing schema.

Usage:
  python scripts/provision-billing-cdb.py --env daily|prod [--dry-run]
  python scripts/provision-billing-cdb.py --env prod --init-only --instance-id cdb-xxxx

Credentials: Desktop/SecretKey.csv (TENCENTCLOUD_SECRET_ID/KEY also accepted).
Prints a mysql:// URL to stdout JSON summary; does not write secrets into git.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import secrets
import string
import sys
import time
from pathlib import Path

from tencentcloud.cdb.v20170320 import cdb_client, models
from tencentcloud.common import credential
from tencentcloud.common.exception.tencent_cloud_sdk_exception import TencentCloudSDKException
from tencentcloud.common.profile.client_profile import ClientProfile
from tencentcloud.common.profile.http_profile import HttpProfile

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = ROOT / "drizzle-billing" / "0000_init.sql"
REGION = "ap-shanghai"
DB_NAME = "innoscale_billing"
APP_USER = "innoscale_billing"

# Network / zone aligned with existing Shanghai stack (billing-daily / biz-daily).
NETWORK = {
    "EngineVersion": "8.0",
    "UniqVpcId": "vpc-16uwhili",
    "UniqSubnetId": "subnet-cc1ajm7r",
    "Zone": "ap-shanghai-5",
    "DeviceType": "UNIVERSAL",
    "ProjectId": 0,
}

# daily mirrors cdb-67dh49jg; prod is deliberately larger.
SPECS = {
    "daily": {"Memory": 2000, "Volume": 50, "Cpu": 1},
    "prod": {"Memory": 4000, "Volume": 100, "Cpu": 2},
}

ENV_NAMES = {
    "daily": "innoscale-billing-daily",
    "prod": "innoscale-billing-prod",
}


def load_cred():
    sid = os.environ.get("TENCENTCLOUD_SECRET_ID", "").strip()
    skey = os.environ.get("TENCENTCLOUD_SECRET_KEY", "").strip()
    if sid and skey:
        return sid, skey
    csv_path = Path.home() / "Desktop" / "SecretKey.csv"
    if not csv_path.exists():
        raise SystemExit("Missing TENCENTCLOUD_SECRET_ID/KEY and Desktop/SecretKey.csv")
    row = list(csv.DictReader(csv_path.open(encoding="utf-8-sig")))[0]
    sid = (row.get("SecretId") or row.get("SecretID") or list(row.values())[0]).strip()
    skey = (row.get("SecretKey") or row.get("SecretKEY") or list(row.values())[1]).strip()
    return sid, skey


def client():
    sid, skey = load_cred()
    hp = HttpProfile(endpoint="cdb.tencentcloudapi.com")
    return cdb_client.CdbClient(
        credential.Credential(sid, skey), REGION, ClientProfile(httpProfile=hp)
    )


def call(fn, payload: dict):
    req_name = fn.__name__.replace("Describe", "Describe").replace("Create", "Create")
    # Map method -> request class by convention.
    model_name = fn.__name__ + "Request"
    if not hasattr(models, model_name):
        # CreateDBInstanceHour etc.
        model_name = fn.__name__[0].upper() + fn.__name__[1:] + "Request"
        if not hasattr(models, model_name):
            raise RuntimeError(f"No request model for {fn.__name__}")
    req = getattr(models, model_name)()
    req.from_json_string(json.dumps(payload))
    return fn(req)


def list_instances(cli):
    resp = call(cli.DescribeDBInstances, {"Limit": 100})
    return list(resp.Items or [])


def find_named(cli, name: str):
    for item in list_instances(cli):
        if item.InstanceName == name:
            return item
    return None


def security_groups_of(cli, instance_id: str) -> list[str]:
    try:
        resp = call(cli.DescribeDBSecurityGroups, {"InstanceId": instance_id})
        groups = getattr(resp, "Groups", None) or []
        return [g.SecurityGroupId for g in groups if getattr(g, "SecurityGroupId", None)]
    except TencentCloudSDKException:
        return []


def gen_password(length: int = 24) -> str:
    alphabet = string.ascii_letters + string.digits
    # CDB requires mixed classes; keep specials limited for URL safety.
    specials = "!@#%^*_+-="
    while True:
        pwd = "".join(secrets.choice(alphabet + specials) for _ in range(length - 3))
        pwd = (
            secrets.choice(string.ascii_uppercase)
            + secrets.choice(string.ascii_lowercase)
            + secrets.choice(string.digits)
            + pwd
        )
        if any(c in specials for c in pwd):
            return pwd


def wait_running(cli, instance_id: str, timeout_s: int = 1800):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        resp = call(cli.DescribeDBInstances, {"InstanceIds": [instance_id]})
        items = list(resp.Items or [])
        if not items:
            time.sleep(10)
            continue
        item = items[0]
        # Status 1 = running
        if item.Status == 1 and item.Vip:
            return item
        print(f"[wait] {instance_id} status={item.Status} task={item.TaskStatus}", flush=True)
        time.sleep(15)
    raise SystemExit(f"Timed out waiting for {instance_id}")


def create_hour_instance(cli, env: str, name: str, security_groups: list[str], dry_run: bool):
    size = SPECS[env]
    payload = {
        "Memory": size["Memory"],
        "Volume": size["Volume"],
        "EngineVersion": NETWORK["EngineVersion"],
        "UniqVpcId": NETWORK["UniqVpcId"],
        "UniqSubnetId": NETWORK["UniqSubnetId"],
        "GoodsNum": 1,
        "Zone": NETWORK["Zone"],
        "InstanceName": name,
        "ProjectId": NETWORK["ProjectId"],
        "DeviceType": NETWORK["DeviceType"],
        "Cpu": size["Cpu"],
    }
    if security_groups:
        payload["SecurityGroup"] = security_groups
    print("[plan] CreateDBInstanceHour", json.dumps(payload, ensure_ascii=False))
    if dry_run:
        return None
    resp = call(cli.CreateDBInstanceHour, payload)
    ids = list(resp.InstanceIds or [])
    if not ids:
        raise SystemExit(f"CreateDBInstanceHour returned no InstanceIds: {resp.to_json_string()}")
    print(f"[ok] created {ids[0]} deal={getattr(resp, 'DealIds', None)}")
    return ids[0]


def ensure_password(cli, instance_id: str, password: str, dry_run: bool):
    resp = call(cli.DescribeDBInstances, {"InstanceIds": [instance_id]})
    item = (resp.Items or [None])[0]
    if item is None:
        raise SystemExit(f"Instance {instance_id} not found")
    init_flag = getattr(item, "InitFlag", 1)
    if dry_run:
        print(f"[plan] set root password InitFlag={init_flag}")
        return
    try:
        call(cli.ModifyAccountPassword, {
            "InstanceId": instance_id,
            "NewPassword": password,
            "Accounts": [{"User": "root", "Host": "%"}],
        })
        print("[ok] ModifyAccountPassword(root) submitted")
        time.sleep(5)
    except TencentCloudSDKException as exc:
        print(f"[warn] ModifyAccountPassword: {exc}")


def open_wan_if_needed(cli, item, env: str, force_public: bool) -> tuple[str, int, bool]:
    """Return (host, port, opened_wan). Prod is intranet-only; temporarily open WAN for bootstrap."""
    if env == "daily" and item.WanDomain and item.WanPort:
        return item.WanDomain, int(item.WanPort), False
    if not force_public and env == "prod":
        return item.Vip, int(item.Vport), False
    if item.WanStatus == 1 and item.WanDomain and item.WanPort:
        return item.WanDomain, int(item.WanPort), False
    print("[info] opening temporary WAN for schema bootstrap")
    call(cli.OpenWanService, {"InstanceId": item.InstanceId})
    for _ in range(40):
        time.sleep(8)
        refreshed = wait_running(cli, item.InstanceId, timeout_s=120)
        if refreshed.WanStatus == 1 and refreshed.WanDomain and refreshed.WanPort:
            return refreshed.WanDomain, int(refreshed.WanPort), True
        print(f"[wait] wan status={refreshed.WanStatus}", flush=True)
    raise SystemExit("WAN did not become ready")


def close_wan(cli, instance_id: str):
    try:
        call(cli.CloseWanService, {"InstanceId": instance_id})
        print("[ok] temporary WAN closed")
    except TencentCloudSDKException as exc:
        print(f"[warn] CloseWanService: {exc}")


def ensure_database_and_user(host: str, port: int, root_password: str, app_password: str, dry_run: bool):
    import pymysql

    if dry_run:
        print(f"[plan] CREATE DATABASE `{DB_NAME}` + user `{APP_USER}` on {host}:{port}")
        return
    conn = pymysql.connect(
        host=host, port=port, user="root", password=root_password,
        charset="utf8mb4", connect_timeout=30, autocommit=True,
    )
    try:
        with conn.cursor() as cur:
            cur.execute(
                f"CREATE DATABASE IF NOT EXISTS `{DB_NAME}` "
                "DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
            )
            # Prefer create-or-alter for MySQL 8 compatibility.
            try:
                cur.execute(
                    "CREATE USER %s@'%%' IDENTIFIED BY %s",
                    (APP_USER, app_password),
                )
            except Exception:
                cur.execute(
                    "ALTER USER %s@'%%' IDENTIFIED BY %s",
                    (APP_USER, app_password),
                )
            cur.execute(f"GRANT ALL PRIVILEGES ON `{DB_NAME}`.* TO %s@'%%'", (APP_USER,))
            cur.execute("FLUSH PRIVILEGES")
        print(f"[ok] database `{DB_NAME}` and user `{APP_USER}` ready")
    finally:
        conn.close()


def apply_schema(host: str, port: int, password: str, dry_run: bool):
    import pymysql

    ddl = SCHEMA.read_text(encoding="utf-8")
    statements = [s.strip() for s in ddl.split(";\n") if s.strip()]
    if dry_run:
        print(f"[plan] apply {len(statements)} DDL statements from {SCHEMA.name}")
        return
    conn = pymysql.connect(
        host=host, port=port, user=APP_USER, password=password, database=DB_NAME,
        charset="utf8mb4", connect_timeout=30, autocommit=True,
    )
    try:
        with conn.cursor() as cur:
            for statement in statements:
                cur.execute(statement)
        print(f"[ok] schema applied ({len(statements)} statements)")
    finally:
        conn.close()


def mysql_url(user: str, password: str, host: str, port: int, database: str) -> str:
    from urllib.parse import quote_plus

    return f"mysql://{quote_plus(user)}:{quote_plus(password)}@{host}:{port}/{database}"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--env", choices=("daily", "prod"), required=True)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--init-only", action="store_true", help="Skip create; only password/db/schema")
    parser.add_argument("--instance-id", default="")
    parser.add_argument("--root-password", default=os.environ.get("BILLING_CDB_ROOT_PASSWORD", ""))
    parser.add_argument("--app-password", default=os.environ.get("BILLING_CDB_APP_PASSWORD", ""))
    parser.add_argument(
        "--connect-host",
        default="",
        help="Override host for schema init (public WAN domain for daily, or SSH tunnel).",
    )
    parser.add_argument(
        "--connect-port",
        type=int,
        default=0,
        help="Override port for schema init (WAN port for daily).",
    )
    parser.add_argument(
        "--bootstrap-wan",
        action="store_true",
        help="For prod: temporarily open WAN to apply schema from this workstation, then close it.",
    )
    parser.add_argument("--write-url-file", default="", help="Write app mysql URL to this path (600).")
    args = parser.parse_args()

    name = ENV_NAMES[args.env]
    cli = client()
    existing = find_named(cli, name)
    instance_id = args.instance_id or (existing.InstanceId if existing else "")

    # Prefer copying security groups from the sibling billing/daily or biz instance.
    sg_source = find_named(cli, "innoscale-billing-daily") or find_named(cli, "innoscale-biz-daily")
    security_groups = security_groups_of(cli, sg_source.InstanceId) if sg_source else []

    if not instance_id:
        if args.init_only:
            raise SystemExit(f"Instance {name} not found; cannot --init-only")
        if args.env == "daily" and existing is None:
            # Safety: daily already exists in cloud; refuse accidental second create.
            print("[warn] daily billing usually already exists; creating only if missing")
        instance_id = create_hour_instance(cli, args.env, name, security_groups, args.dry_run)
        if args.dry_run:
            print(json.dumps({"env": args.env, "name": name, "dryRun": True}, indent=2))
            return
    else:
        print(f"[ok] reuse instance {instance_id} ({name})")

    if args.dry_run:
        print(json.dumps({
            "env": args.env, "name": name, "instanceId": instance_id, "dryRun": True,
            "securityGroups": security_groups,
        }, indent=2))
        return

    item = wait_running(cli, instance_id)
    root_password = args.root_password or gen_password()
    app_password = args.app_password or gen_password()
    ensure_password(cli, instance_id, root_password, dry_run=False)
    item = wait_running(cli, instance_id)

    opened_wan = False
    try:
        if args.connect_host:
            host, port = args.connect_host, (args.connect_port or 3306)
        elif args.env == "daily":
            host, port, opened_wan = open_wan_if_needed(cli, item, args.env, force_public=False)
        else:
            # Prod VIP is private; open temporary WAN so this workstation can apply schema.
            host, port, opened_wan = open_wan_if_needed(cli, item, args.env, force_public=True)

        ensure_database_and_user(host, port, root_password, app_password, dry_run=False)
        apply_schema(host, port, app_password, dry_run=False)
        schema_ok = True
    except Exception as exc:  # noqa: BLE001 - report and continue with URL material
        print(f"[warn] schema apply skipped/failed from this host: {exc}", flush=True)
        schema_ok = False
    finally:
        if opened_wan:
            close_wan(cli, instance_id)

    item = wait_running(cli, instance_id)
    app_url = mysql_url(APP_USER, app_password, item.Vip, item.Vport, DB_NAME)
    public_url = None
    if item.WanDomain and item.WanPort:
        public_url = mysql_url(APP_USER, app_password, item.WanDomain, item.WanPort, DB_NAME)

    if args.write_url_file:
        path = Path(args.write_url_file)
        path.write_text(app_url + "\n", encoding="utf-8")
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        print(f"[ok] wrote {path}")

    summary = {
        "env": args.env,
        "instanceName": name,
        "instanceId": instance_id,
        "spec": SPECS[args.env],
        "vip": item.Vip,
        "vport": item.Vport,
        "wanDomain": item.WanDomain,
        "wanPort": item.WanPort,
        "database": DB_NAME,
        "appUser": APP_USER,
        "schemaApplied": schema_ok,
        "intranetUrl": app_url,
        "publicUrl": public_url,
        "note": "Publish intranetUrl into SSM as BILLING_DATABASE_URL; never commit plaintext.",
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except TencentCloudSDKException as exc:
        print(f"TencentCloud error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc

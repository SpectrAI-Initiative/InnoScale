"""Out-of-band helpers for the AGS acceptance host: what the browser cannot do.

Fault injection for gates that are about what happens when something underneath
breaks: stop an AGS instance behind the control plane's back (S6 / drift), damage
a checkpoint pointer in COS (S9). Credentials come from the stack's env file
(ACCEPT_STACK_ENV, default <repo>/.env.docker.local); nothing is printed.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import hmac
import json
import os
import time
import urllib.parse
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]


def stack_env() -> dict[str, str]:
    path = Path(os.environ.get("ACCEPT_STACK_ENV") or REPO / ".env.docker.local")
    env: dict[str, str] = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                env[key.strip()] = value.strip()
    return env


# ------------------------------------------------------------------ AGS (TC3)


def tc3_call(service: str, version: str, action: str, params: dict, env: dict[str, str] | None = None, region: str | None = None) -> dict:
    """Tencent Cloud API 3.0 call (TC3-HMAC-SHA256)."""
    env = env or stack_env()
    secret_id, secret_key = env["TENCENTCLOUD_SECRET_ID"], env["TENCENTCLOUD_SECRET_KEY"]
    host = f"{service}.tencentcloudapi.com"
    region = region or env.get("SANDBOX_AGS_REGION", "ap-shanghai")
    payload = json.dumps(params)
    ts = int(time.time())
    date = _dt.datetime.fromtimestamp(ts, _dt.timezone.utc).strftime("%Y-%m-%d")
    canonical = "\n".join([
        "POST", "/", "",
        f"content-type:application/json; charset=utf-8\nhost:{host}\n",
        "content-type;host",
        hashlib.sha256(payload.encode()).hexdigest(),
    ])
    scope = f"{date}/{service}/tc3_request"
    to_sign = "\n".join(["TC3-HMAC-SHA256", str(ts), scope, hashlib.sha256(canonical.encode()).hexdigest()])

    def _h(key: bytes, msg: str) -> bytes:
        return hmac.new(key, msg.encode(), hashlib.sha256).digest()

    signing = _h(_h(_h(f"TC3{secret_key}".encode(), date), service), "tc3_request")
    signature = hmac.new(signing, to_sign.encode(), hashlib.sha256).hexdigest()
    request = urllib.request.Request(
        f"https://{host}",
        data=payload.encode(),
        method="POST",
        headers={
            "Authorization": f"TC3-HMAC-SHA256 Credential={secret_id}/{scope}, SignedHeaders=content-type;host, Signature={signature}",
            "Content-Type": "application/json; charset=utf-8",
            "Host": host,
            "X-TC-Action": action,
            "X-TC-Timestamp": str(ts),
            "X-TC-Version": version,
            "X-TC-Region": region,
        },
    )
    for attempt in range(5):  # flaky client networks: retry transport errors, never API errors
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                body = json.loads(response.read())["Response"]
            break
        except (urllib.error.URLError, ConnectionError, TimeoutError):
            if attempt == 4:
                raise
            time.sleep(2 * (attempt + 1))
    if "Error" in body:
        raise RuntimeError(f"{action}: {body['Error']['Code']}: {body['Error']['Message']}")
    return body


def ags_call(action: str, params: dict, env: dict[str, str] | None = None) -> dict:
    return tc3_call("ags", "2025-09-20", action, params, env)


def tat_run(instance_id: str, script: str, timeout: int = 60, env: dict[str, str] | None = None) -> str:
    """Run a shell script on a CVM through the TAT agent and return its output."""
    import base64

    run = tc3_call("tat", "2020-10-28", "RunCommand", {
        "Content": base64.b64encode(script.encode()).decode(), "CommandType": "SHELL",
        "InstanceIds": [instance_id], "Timeout": timeout, "SaveCommand": False,
    }, env)
    invocation = run["InvocationId"]
    for _ in range(timeout + 10):
        time.sleep(2)
        task = tc3_call("tat", "2020-10-28", "DescribeInvocationTasks", {
            "Filters": [{"Name": "invocation-id", "Values": [invocation]}], "HideOutput": False,
        }, env)["InvocationTaskSet"][0]
        if task["TaskStatus"] not in ("PENDING", "DELIVERING", "DELIVER_DELAYED", "START", "RUNNING"):
            return base64.b64decode((task.get("TaskResult") or {}).get("Output") or "").decode(errors="replace")
    raise RuntimeError("TAT command did not finish")


def ags_all_instances() -> list[dict]:
    """Every instance of the account, all pages (stopped ones pile up past the first 100)."""
    out: list[dict] = []
    token = None
    while True:
        page = ags_call("DescribeSandboxInstanceList", {"MaxResults": 100, **({"NextToken": token} if token else {})})
        out.extend(page.get("InstanceSet") or [])
        token = page.get("NextToken")
        if not token:
            return out


def ags_instances_for_sandbox(sandbox_id: str) -> list[dict]:
    """AGS instances the broker tagged with this sandbox id (any status)."""
    out = []
    for item in ags_all_instances():
        tags = {m.get("Name"): m.get("Value") for m in item.get("Metadata") or []}
        if tags.get("innoscale-sandbox-id") == sandbox_id:
            out.append(item)
    return out


def ags_stop(instance_id: str) -> None:
    ags_call("StopSandboxInstance", {"InstanceId": instance_id})


def ags_active_count() -> int:
    """Instances of this account that are not stopped (any tool)."""
    return sum(1 for item in ags_all_instances() if item.get("Status") not in ("STOPPED", "FAILED"))


# ------------------------------------------------------------------ COS


def _cos_auth(secret_id: str, secret_key: str, method: str, path: str, headers: dict[str, str]) -> str:
    start = int(time.time())
    key_time = f"{start};{start + 600}"
    sign_key = hmac.new(secret_key.encode(), key_time.encode(), hashlib.sha1).hexdigest()
    lowered = {k.lower(): v for k, v in headers.items()}
    names = sorted(lowered)
    header_str = "&".join(f"{n}={urllib.parse.quote(lowered[n], safe='-_.~')}" for n in names)
    http_string = f"{method.lower()}\n{path}\n\n{header_str}\n"
    string_to_sign = f"sha1\n{key_time}\n{hashlib.sha1(http_string.encode()).hexdigest()}\n"
    signature = hmac.new(sign_key.encode(), string_to_sign.encode(), hashlib.sha1).hexdigest()
    return "&".join([
        "q-sign-algorithm=sha1", f"q-ak={secret_id}", f"q-sign-time={key_time}", f"q-key-time={key_time}",
        f"q-header-list={';'.join(names)}", "q-url-param-list=", f"q-signature={signature}",
    ])


def cos_request(method: str, key: str, body: bytes | None = None, env: dict[str, str] | None = None) -> tuple[int, bytes]:
    env = env or stack_env()
    bucket, region = env["COS_BUCKET"], env.get("COS_REGION", "ap-shanghai")
    host = f"{bucket}.cos.{region}.myqcloud.com"
    path = "/" + "/".join(urllib.parse.quote(part, safe="") for part in key.split("/"))
    headers = {"host": host}
    request = urllib.request.Request(
        f"https://{host}{path}", data=body, method=method,
        headers={"Authorization": _cos_auth(env["COS_SECRET_ID"], env["COS_SECRET_KEY"], method, path, headers)},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def checkpoint_prefix(user_id: str, workspace_id: str, session_id: str, env: dict[str, str] | None = None) -> str:
    env = env or stack_env()
    prefix = env.get("COS_KEY_PREFIX", "agent").strip("/")
    return f"{prefix}/{user_id}/{workspace_id}/runtime/{session_id}"


# ------------------------------------------------------------------ MySQL (read-only checks)


def db_scalar(sql: str, args: tuple = (), env: dict[str, str] | None = None):
    """First column of the first row, from the stack's DATABASE_URL. Read-only checks only."""
    import re
    from urllib.parse import unquote

    import pymysql

    url = (env or stack_env())["DATABASE_URL"]
    m = re.match(r"mysql://([^:]+):([^@]+)@([^:/]+)(?::(\d+))?/([^?]+)", url)
    if not m:
        raise RuntimeError("DATABASE_URL is not a mysql:// URL")
    conn = pymysql.connect(host=m[3], port=int(m[4] or 3306), user=unquote(m[1]), password=unquote(m[2]), database=m[5])
    try:
        with conn.cursor() as cur:
            cur.execute(sql, args)
            row = cur.fetchone()
            return row[0] if row else None
    finally:
        conn.close()


def binding_count(product_session_id: str) -> int:
    return int(db_scalar("SELECT COUNT(*) FROM agent_runtime_sessions WHERE product_session_id = %s", (product_session_id,)) or 0)


def sandbox_status(sandbox_id: str) -> str | None:
    """The broker's row status, including released and failed ones /api/sandbox/me no longer lists."""
    return db_scalar("SELECT status FROM sandbox_instances WHERE id = %s", (sandbox_id,))


def _db_connect(env: dict[str, str] | None = None):
    import re
    from urllib.parse import unquote

    import pymysql

    url = (env or stack_env())["DATABASE_URL"]
    m = re.match(r"mysql://([^:]+):([^@]+)@([^:/]+)(?::(\d+))?/([^?]+)", url)
    if not m:
        raise RuntimeError("DATABASE_URL is not a mysql:// URL")
    return pymysql.connect(host=m[3], port=int(m[4] or 3306), user=unquote(m[1]), password=unquote(m[2]),
                           database=m[5], autocommit=True, cursorclass=pymysql.cursors.DictCursor)


def sandbox_row(sandbox_id: str) -> dict | None:
    conn = _db_connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM sandbox_instances WHERE id = %s", (sandbox_id,))
            return cur.fetchone()
    finally:
        conn.close()


def sandbox_rows_for_session(session_id: str) -> list[dict]:
    conn = _db_connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT id, status, provider_ref, last_active_at, status_detail FROM sandbox_instances WHERE session_id = %s", (session_id,))
            return list(cur.fetchall())
    finally:
        conn.close()


def set_sandbox_activity(sandbox_id: str, status: str, last_active_at: str) -> None:
    """Acceptance only, on the test account's own row: stand in for a turn in progress (markBusy has no caller yet)."""
    assert status in ("busy", "bound")
    conn = _db_connect()
    try:
        with conn.cursor() as cur:
            cur.execute("UPDATE sandbox_instances SET status = %s, last_active_at = %s WHERE id = %s AND status IN ('bound','busy')",
                        (status, last_active_at, sandbox_id))
            assert cur.rowcount == 1, "the sandbox must be live"
    finally:
        conn.close()


def restart_control_plane(timeout: float = 180) -> float:
    """Restart the api container (and the gateway in front of it); return seconds until /login answers again."""
    import subprocess

    started = time.monotonic()
    subprocess.run(["docker", "restart", "innoscale-api-1"], check=True, capture_output=True, timeout=120)
    deadline = started + timeout
    while time.monotonic() < deadline:
        if subprocess.run(["curl", "-fsS", "-o", "/dev/null", "http://127.0.0.1:8787/health"], capture_output=True).returncode == 0:
            break
        time.sleep(2)
    subprocess.run(["docker", "restart", "innoscale-gateway-1"], check=True, capture_output=True, timeout=120)
    while time.monotonic() < deadline:
        if subprocess.run(["curl", "-fsS", "-o", "/dev/null", "http://127.0.0.1:3000/login"], capture_output=True).returncode == 0:
            return time.monotonic() - started
        time.sleep(2)
    raise RuntimeError("the control plane did not come back")

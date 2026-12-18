#!/usr/bin/env python3
"""把本地 Keycloak 主题同步到 daily 云服务器（唯一同步通道）。

日常改完主题（CSS/JS/FTL/properties）后只需：

    python3 deploy/keycloak/daily-sync.py            # 同步主题 + 校验
    python3 deploy/keycloak/daily-sync.py run "cmd"  # 在 daily 上执行命令
    python3 deploy/keycloak/daily-sync.py restart    # 重启 Keycloak 容器（改 ftl/properties 后需要）

约定（踩过的坑，见 docs/keycloak-local.md）：
  * 必须用 tar --no-xattrs 打包，否则 macOS 会带出 ._* 垃圾文件；
  * 必须用 rsync --delete 就地覆盖，禁止 rm -rf 主题目录（bind mount 绑 inode，删了就断）；
  * 同步后立刻比对本地与线上 CSS/JS 的 sha256，防止"以为同步了其实没有"；
  * 改 .ftl / messages / theme.properties 后必须 restart（模板缓存不吃 -D 开关）；
    只改 CSS/JS 则不用。

凭据从仓库根目录 SecretKey.csv 读取（该文件在 .gitignore 中，永远不进 git）。
"""
import base64
import csv
import hashlib
import hmac
import json
import pathlib
import sys
import time
import urllib.request
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parents[2]          # 仓库根目录
THEME_SRC = ROOT / "deploy/keycloak/themes/innoscale"        # 本地主题目录
THEME_DST = "/opt/innoscale-keycloak/themes/innoscale"       # daily 上的主题目录
CONTAINER = "innoscale-keycloak-identity-keycloak-1"
INSTANCE = "ins-kxqvtyfj"
REGION = "ap-shanghai"
HOST, SERVICE, VERSION = "tat.tencentcloudapi.com", "tat", "2020-10-28"


def credentials() -> tuple[str, str]:
    """SecretId/Key 只从 gitignore 的 SecretKey.csv 读，绝不在脚本里写死。"""
    for path in (ROOT / "SecretKey.csv", ROOT / "SecretKey.local.csv"):
        if path.exists():
            with open(path, encoding="utf-8-sig") as f:
                for row in csv.reader(f):
                    if row and row[0].startswith("AKID"):
                        return row[0], row[1]
    raise SystemExit("找不到 SecretKey.csv（已 gitignore，含腾讯云主账号密钥）")


def call(action: str, payload: dict) -> dict:
    sid, skey = credentials()
    body = json.dumps(payload, separators=(",", ":"))
    ts = int(time.time())
    date = datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d")
    ct = "application/json; charset=utf-8"
    canonical = "\n".join([
        "POST", "/", "", f"content-type:{ct}", f"host:{HOST}", "",
        "content-type;host", hashlib.sha256(body.encode()).hexdigest(),
    ])
    scope = f"{date}/{SERVICE}/tc3_request"
    sts = "\n".join(["TC3-HMAC-SHA256", str(ts), scope,
                     hashlib.sha256(canonical.encode()).hexdigest()])
    k = hmac.new(hmac.new(hmac.new(f"TC3{skey}".encode(), date.encode(),
                                   hashlib.sha256).digest(), SERVICE.encode(),
                           hashlib.sha256).digest(), b"tc3_request", hashlib.sha256).digest()
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    req = urllib.request.Request(f"https://{HOST}", data=body.encode(), method="POST",
        headers={"Authorization": f"TC3-HMAC-SHA256 Credential={sid}/{scope}, "
                 "SignedHeaders=content-type;host, " + f"Signature={sig}",
                 "Content-Type": ct, "Host": HOST, "X-TC-Action": action,
                 "X-TC-Version": VERSION, "X-TC-Region": REGION,
                 "X-TC-Timestamp": str(ts)})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def run(command: str, timeout: int = 120) -> str:
    res = call("RunCommand", {"InstanceIds": [INSTANCE], "CommandType": "SHELL",
                              "Content": base64.b64encode(command.encode()).decode(),
                              "Timeout": timeout})
    resp = res["Response"]
    if "Error" in resp:
        raise SystemExit(f"RunCommand error: {resp['Error']}")
    inv = resp["InvocationId"]
    for _ in range(90):
        time.sleep(2)
        out = call("DescribeInvocationTasks",
                   {"Filters": [{"Name": "invocation-id", "Values": [inv]}],
                    "HideOutput": False})
        task = out["Response"]["InvocationTaskSet"][0]
        if task["TaskStatus"] in ("SUCCESS", "FAILED", "TIMEOUT", "CANCELLED"):
            raw = task.get("TaskResult", {}).get("Output", "")
            return base64.b64decode(raw).decode(errors="replace") if raw else ""
    raise SystemExit("TAT task timed out")


def put(local: pathlib.Path, remote: str, chunk: int = 24000) -> None:
    data = base64.b64encode(local.read_bytes()).decode()
    run(f"rm -f {remote}.b64")
    for i in range(0, len(data), chunk):
        run(f"printf '%s' '{data[i:i + chunk]}' >> {remote}.b64")
    run(f"base64 -d {remote}.b64 > {remote} && rm -f {remote}.b64 && ls -l {remote}")


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sync_theme() -> None:
    import subprocess, tempfile
    with tempfile.NamedTemporaryFile(suffix=".tar.gz", delete=True) as pkg:
        subprocess.run(["tar", "--no-xattrs", "-czf", pkg.name,
                        "-C", str(THEME_SRC.parent), THEME_SRC.name], check=True)
        remote_pkg = "/tmp/theme-sync.tar.gz"
        put(pathlib.Path(pkg.name), remote_pkg)
    run(f"set -e; rm -rf /tmp/theme-sync-new; mkdir -p /tmp/theme-sync-new; "
        f"tar -xzf {remote_pkg} -C /tmp/theme-sync-new; "
        f"rsync -a --delete /tmp/theme-sync-new/innoscale/ {THEME_DST}/; "
        f"find {THEME_DST} -name '._*' -delete; "
        f"rm -f {remote_pkg}")
    verify()


def verify() -> None:
    pairs = [
        "login/resources/css/innoscale-auth.css",
        "login/resources/js/innoscale-auth.js",
    ]
    ok = True
    for rel in pairs:
        remote_hash = run(f"sha256sum {THEME_DST}/{rel} | cut -d' ' -f1").strip()
        local_hash = sha256(THEME_SRC / rel)
        status = "OK " if remote_hash == local_hash else "MISMATCH"
        if remote_hash != local_hash:
            ok = False
        print(f"  [{status}] {rel}  local={local_hash[:12]} remote={remote_hash[:12]}")
    print("PASS: daily 与仓库一致" if ok else "FAIL: 请检查同步输出")
    sys.exit(0 if ok else 1)


def restart() -> None:
    run(f"docker restart {CONTAINER} >/dev/null 2>&1; "
        f"for i in $(seq 1 60); do "
        f"code=$(curl -s -o /dev/null -w '%{{http_code}}' "
        f"http://127.0.0.1:8280/realms/innoscale/.well-known/openid-configuration); "
        f"[ \"$code\" = 200 ] && echo 'keycloak ready' && break; sleep 3; done")
    print("restarted")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "sync"
    if cmd == "sync":
        sync_theme()
    elif cmd == "verify":
        verify()
    elif cmd == "restart":
        restart()
    elif cmd == "run":
        print(run(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 120))
    elif cmd == "put":
        put(pathlib.Path(sys.argv[2]), sys.argv[3])
        print("uploaded")
    else:
        raise SystemExit(__doc__)

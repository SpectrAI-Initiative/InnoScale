#!/usr/bin/env python3
"""给没有手机号的老用户预挂「补绑手机号」动作（幂等，默认 dry-run）。

一期用户迁移用。其实不做也能工作：innoscale-require-phone 会在每次登录时兜住
没有手机号的账号。这个脚本只是为了「上线前就把动作挂好」，让用户在登录页
第一眼就看到要求，而不是先输一次密码再被拦。

    python3 deploy/keycloak/realm/backfill-phone-action.py --base ... --password ...
    python3 deploy/keycloak/realm/backfill-phone-action.py ... --apply
"""
from __future__ import annotations

import argparse
import json
import urllib.error
import urllib.parse
import urllib.request

ACTION = "UPDATE_PHONE_NUMBER"
PHONE_ATTRIBUTE = "phoneNumber"


class Admin:
    def __init__(self, base: str, realm: str, user: str, password: str):
        self.base = base.rstrip("/")
        self.realm = realm
        body = urllib.parse.urlencode({
            "client_id": "admin-cli", "username": user,
            "password": password, "grant_type": "password",
        }).encode()
        request = urllib.request.Request(
            f"{self.base}/realms/master/protocol/openid-connect/token", data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"})
        with urllib.request.urlopen(request, timeout=30) as response:
            self.token = json.load(response)["access_token"]

    def call(self, method: str, path: str, body=None, expect=(200, 201, 204)):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(
            f"{self.base}/admin/realms/{urllib.parse.quote(self.realm, safe='')}{path}",
            data=data, method=method,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                raw = response.read()
                if response.status not in expect:
                    raise RuntimeError(f"{method} {path} -> {response.status}")
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", "replace")[:300]
            raise RuntimeError(f"{method} {path} -> {error.code}: {detail}") from error

    def users(self):
        """按页拉全部用户，避免只处理第一页。"""
        page, out = 0, []
        while True:
            batch = self.call("GET", f"/users?first={page * 100}&max=100", expect=(200,))
            if not batch:
                return out
            out.extend(batch)
            if len(batch) < 100:
                return out
            page += 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="http://127.0.0.1:8280")
    parser.add_argument("--realm", default="innoscale")
    parser.add_argument("--user", default="admin")
    parser.add_argument("--password", required=True)
    parser.add_argument("--apply", action="store_true", help="真正写入；默认只列出")
    args = parser.parse_args()

    admin = Admin(args.base, args.realm, args.user, args.password)
    todo, done, skipped = [], 0, 0
    for user in admin.users():
        if user.get("serviceAccountClientLink") or user.get("federationLink"):
            skipped += 1
            continue
        phone = (user.get("attributes") or {}).get(PHONE_ATTRIBUTE)
        if phone and phone[0].strip():
            skipped += 1
            continue
        actions = user.get("requiredActions") or []
        if ACTION in actions:
            done += 1
            continue
        todo.append((user["id"], user["username"]))

    print(f"无手机号且未挂动作：{len(todo)}；已挂：{done}；跳过（有号/服务账号）：{skipped}")
    for _, username in todo[:20]:
        print("  -", username)
    if len(todo) > 20:
        print(f"  ... 另有 {len(todo) - 20} 个")

    if not args.apply:
        print("dry-run：加 --apply 才写入")
        return 0

    for user_id, _ in todo:
        current = admin.call("GET", f"/users/{user_id}", expect=(200,))
        actions = list(current.get("requiredActions") or [])
        if ACTION in actions:
            continue
        actions.append(ACTION)
        current["requiredActions"] = actions
        admin.call("PUT", f"/users/{user_id}", current)
    print(f"已写入 {len(todo)} 个用户")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

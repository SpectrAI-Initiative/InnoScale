#!/usr/bin/env python3
"""构建 InnoScale 的认证流程（幂等）。

为什么流程不在 realm.yaml 里：Keycloak 的 flow 导入对子流程和 execution 优先级
没有稳定语义（同一 priority 时按行 id 排序，import 后全部变 0），2026-12-07 的
登录 400 就是这么来的。这里用 Admin REST 一步步建，并在最后**校验真实顺序**，
不对就抛错，绝不留下一个「看起来成功、实际登录不了」的流程。

流程：
  innoscale-browser
      auth-cookie                       ALTERNATIVE
      auth-spnego                       DISABLED
      identity-provider-redirector      ALTERNATIVE
      innoscale-browser forms           ALTERNATIVE
          innoscale-username-form       REQUIRED   ← 手机号或邮箱（手机号按属性回查）
          auth-password-form            REQUIRED
          innoscale-browser 2FA         CONDITIONAL
      innoscale-require-phone           REQUIRED   ← 没有手机号就强制补绑

  innoscale-registration
      innoscale-registration form
          registration-phone-username-creation  REQUIRED
          registration-phone                    REQUIRED
          registration-password-action          REQUIRED

用法：
    python3 deploy/keycloak/realm/bootstrap-flows.py \
        --base http://127.0.0.1:8280 --realm innoscale --password "$KC_ADMIN_PASSWORD"
"""
from __future__ import annotations

import argparse
import json
import os
import urllib.error
import urllib.parse
import urllib.request

BROWSER = "innoscale-browser"
BROWSER_FORMS = BROWSER + " forms"
BROWSER_2FA = BROWSER + " 2FA"
REGISTRATION = "innoscale-registration"
REGISTRATION_FORM = REGISTRATION + " form"

PHONE_GATE = "innoscale-require-phone"
IDENTIFY_FORM = "innoscale-username-form"
# 早期版本用于改写表单值的 execution，已被 innoscale-username-form 取代，应用时清掉。
PHONE_RESOLVE = "innoscale-resolve-phone"
PHONE_CREATE = "registration-phone-username-creation"
PHONE_CODE = "registration-phone"
PHONE_CREATE_CONFIG = "innoscale-registration-phone-creation"


class Admin:
    def __init__(self, base: str, realm: str, user: str, password: str) -> None:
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
            if error.code in expect:
                # 幂等场景（删一个本来就不存在的东西）不算错。
                return None
            detail = error.read().decode("utf-8", "replace")[:400]
            raise RuntimeError(f"{method} {path} -> {error.code}: {detail}") from error

    def get(self, path: str):
        return self.call("GET", path, expect=(200,))


def q(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def flows(admin: Admin) -> list[dict]:
    return admin.get("/authentication/flows")


def flow(admin: Admin, alias: str) -> dict | None:
    return next((f for f in flows(admin) if f["alias"] == alias), None)


def executions(admin: Admin, alias: str) -> list[dict]:
    return admin.get(f"/authentication/flows/{q(alias)}/executions")


def ensure_flow(admin: Admin, new_alias: str, base_alias: str) -> None:
    if flow(admin, new_alias):
        print(f"  = {new_alias} 已存在")
        return
    admin.call("POST", f"/authentication/flows/{q(base_alias)}/copy", {"newName": new_alias})
    print(f"  + {new_alias} 复制自 {base_alias}")


def subflow_alias(admin: Admin, parent: str, keyword: str) -> str:
    rows = [e for e in executions(admin, parent)
            if e.get("flowId") and keyword.lower() in (e.get("displayName") or "").lower()]
    if not rows:
        raise RuntimeError(f"{parent} 下找不到 *{keyword}* 子流程")
    return rows[0]["displayName"]


def set_requirement(admin: Admin, parent: str, execution: dict, requirement: str) -> None:
    admin.call("PUT", f"/authentication/flows/{q(parent)}/executions",
               {**execution, "requirement": requirement})


def add_execution(admin: Admin, parent: str, provider: str, requirement: str = "REQUIRED") -> dict:
    existing = next((e for e in executions(admin, parent) if e.get("providerId") == provider), None)
    if existing:
        if existing.get("requirement") != requirement:
            set_requirement(admin, parent, existing, requirement)
            print(f"  * {provider} -> {requirement}")
        else:
            print(f"  = {provider} 已就位")
        return existing
    admin.call("POST", f"/authentication/flows/{q(parent)}/executions/execution",
               {"provider": provider})
    created = next((e for e in executions(admin, parent) if e.get("providerId") == provider), None)
    if not created:
        raise RuntimeError(f"{provider} 未创建成功（{parent}）")
    set_requirement(admin, parent, created, requirement)
    print(f"  + {provider} -> {parent} ({requirement})")
    return created


def delete_execution(admin: Admin, execution_id: str) -> None:
    admin.call("DELETE", f"/authentication/executions/{execution_id}", expect=(204, 404))


def label(execution: dict) -> str:
    """execution 或子流程的稳定名字，用于排序与校验。"""
    if execution.get("providerId"):
        return execution["providerId"]
    if execution.get("flowId"):
        return "2FA" if "2fa" in (execution.get("displayName") or "").lower() else "subflow"
    return "unknown"


def visible(admin: Admin, parent: str) -> list[dict]:
    """同层、未禁用的 execution，按真实 index 排序。"""
    rows = [e for e in executions(admin, parent)
            if (e.get("level") or 0) == 0 and e.get("requirement") != "DISABLED"]
    return sorted(rows, key=lambda e: e["index"])


def place_after(admin: Admin, parent: str, provider: str, anchor: str | None) -> None:
    """把 provider 排到 anchor 之后（anchor 为 None 表示排到第一个）。

    Keycloak 只有 raise/lower-priority 两个「挪一格」的接口，而且 index 还包含
    被禁用的行，拿 index 直接比较会算错。这里每次都以**可见行的位置**为准，
    像冒泡排序一样收敛，最后必须到位，否则抛错。
    """
    for _ in range(20):
        rows = visible(admin, parent)
        names = [label(e) for e in rows]
        if provider not in names:
            raise RuntimeError(f"{parent} 里找不到 {provider}（现有 {names}）")
        position = names.index(provider)
        want = 0 if anchor is None else names.index(anchor) + 1 if anchor in names else None
        if want is None:
            raise RuntimeError(f"{parent} 里找不到锚点 {anchor}（现有 {names}）")
        if position == want:
            return
        if position > want:
            admin.call("POST", f"/authentication/executions/{rows[position]['id']}/raise-priority",
                       expect=(200, 204))
        else:
            # 需要往后：把挡在前面的那一个抬上去，自己就退一格。
            admin.call("POST", f"/authentication/executions/{rows[position + 1]['id']}/raise-priority",
                       expect=(200, 204))
    raise RuntimeError(f"无法把 {provider} 排到 {anchor} 之后")


def configure_execution(admin: Admin, parent: str, provider: str, config: dict) -> None:
    execution = next((e for e in executions(admin, parent) if e.get("providerId") == provider), None)
    if not execution:
        raise RuntimeError(f"{provider} not found in {parent}")
    desired = {"alias": PHONE_CREATE_CONFIG, "config": config}
    config_id = execution.get("authenticationConfig")
    if config_id:
        current = admin.get(f"/authentication/config/{config_id}")
        if current.get("alias") == desired["alias"] and current.get("config") == config:
            print(f"  = {provider} 配置已一致")
            return
        # Update in place: deleting/recreating changes IDs on every deployment
        # and briefly leaves a live authentication step without its config.
        admin.call("PUT", f"/authentication/config/{config_id}",
                   {**current, **desired}, expect=(204,))
    else:
        admin.call("POST", f"/authentication/executions/{execution['id']}/config", desired)
    print(f"  * {provider} 配置已更新")


def build_browser(admin: Admin) -> None:
    print("browser 流程")
    ensure_flow(admin, BROWSER, "browser")
    forms = subflow_alias(admin, BROWSER, "forms")

    # 只要「先标识、再密码」两步：关掉合并表单，补两个独立步骤。
    combined = next((e for e in executions(admin, forms)
                     if e.get("providerId") == "auth-username-password-form"), None)
    if combined and combined.get("requirement") != "DISABLED":
        set_requirement(admin, forms, combined, "DISABLED")
        print("  * auth-username-password-form -> DISABLED")

    # 标识这一步换成自研的 innoscale-username-form：手机号除了 username/email，
    # 还按 phoneNumber 属性反查（老用户用户名是邮箱，手机号要能登录）。
    stale = next((e for e in executions(admin, forms)
                  if e.get("providerId") in ("auth-username-form", PHONE_RESOLVE)), None)
    while stale:
        if stale.get("providerId") == "auth-username-form":
            set_requirement(admin, forms, stale, "DISABLED")
            print("  * auth-username-form -> DISABLED（由 innoscale-username-form 接管）")
        else:
            delete_execution(admin, stale["id"])
            print("  - 清理废弃的 innoscale-resolve-phone")
        stale = next((e for e in executions(admin, forms)
                      if e.get("providerId") in ("auth-username-form", PHONE_RESOLVE)
                      and (e.get("requirement") != "DISABLED")), None)

    add_execution(admin, forms, IDENTIFY_FORM, "REQUIRED")
    add_execution(admin, forms, "auth-password-form", "REQUIRED")

    if not any(e.get("flowId") and "2fa" in (e.get("displayName") or "").lower()
               for e in executions(admin, forms)):
        raise RuntimeError(f"{forms} 下找不到 2FA 子流程")

    # REQUIRED 与 ALTERNATIVE 不能同层（Keycloak 会忽略 alternative），
    # 所以准入闸门放在 forms 子流程末尾，而不是 browser 顶层。
    stale = next((e for e in executions(admin, BROWSER)
                  if e.get("providerId") == PHONE_GATE and (e.get("level") or 0) == 0), None)
    if stale:
        delete_execution(admin, stale["id"])
        print("  - 清理顶层的 innoscale-require-phone（必须放在 forms 内）")
    add_execution(admin, forms, PHONE_GATE, "REQUIRED")

    # 顺序：标识 → 密码 → 2FA → 准入闸门，全部按真实 index 收敛。
    place_after(admin, forms, IDENTIFY_FORM, None)
    place_after(admin, forms, "auth-password-form", IDENTIFY_FORM)
    place_after(admin, forms, "2FA", "auth-password-form")
    place_after(admin, forms, PHONE_GATE, "2FA")

    # 2FA 保持 CONDITIONAL；WebAuthn 允许用户自愿启用。
    twofa = subflow_alias(admin, forms, "2fa")
    for provider in ("webauthn-authenticator", "auth-recovery-authn-code-form"):
        row = next((e for e in executions(admin, twofa) if e.get("providerId") == provider), None)
        if row and row.get("requirement") == "DISABLED":
            set_requirement(admin, twofa, row, "ALTERNATIVE")
            print(f"  * {provider} -> ALTERNATIVE（可选第二因素）")


def build_registration(admin: Admin) -> None:
    print("registration 流程")
    ensure_flow(admin, REGISTRATION, "registration")
    parent = subflow_alias(admin, REGISTRATION, "form")

    # 原生「建号」换成插件的手机号建号；再补验证码与密码两步。
    add_execution(admin, parent, PHONE_CREATE, "REQUIRED")
    native = next((e for e in executions(admin, parent)
                   if e.get("providerId") == "registration-user-creation"), None)
    if native:
        delete_execution(admin, native["id"])
        print("  - registration-user-creation 已移除（由手机号建号替代）")
    add_execution(admin, parent, PHONE_CODE, "REQUIRED")

    password = next((e for e in executions(admin, parent)
                     if e.get("providerId") == "registration-password-action"), None)
    if password and password.get("requirement") != "REQUIRED":
        set_requirement(admin, parent, password, "REQUIRED")
        print("  * registration-password-action -> REQUIRED")

    # 顺序：手机号建号 → 验证码 → 密码。
    place_after(admin, parent, PHONE_CREATE, None)
    place_after(admin, parent, PHONE_CODE, PHONE_CREATE)
    place_after(admin, parent, "registration-password-action", PHONE_CODE)

    configure_execution(admin, parent, PHONE_CREATE, {
        "phoneNumberAsUsername": "false",
        "hideName": "true",
        "hideEmail": "false",
    })


def verify(admin: Admin) -> None:
    """真实顺序校验：只相信 API 返回的 index，不相信「调用成功」。"""
    print("校验顺序")
    problems = []

    def direct(alias: str) -> list[str]:
        return [label(e) for e in visible(admin, alias)]

    forms_alias = subflow_alias(admin, BROWSER, "forms")
    order = direct(forms_alias)
    expected_browser = [IDENTIFY_FORM, "auth-password-form", "2FA", PHONE_GATE]
    if order != expected_browser:
        problems.append(f"browser forms 顺序异常：{order}（期望 {expected_browser}）")

    parent = subflow_alias(admin, REGISTRATION, "form")
    order = direct(parent)
    expected = [PHONE_CREATE, PHONE_CODE, "registration-password-action"]
    if order != expected:
        problems.append(f"registration 顺序异常：{order}（期望 {expected}）")

    if problems:
        raise RuntimeError("；".join(problems))
    print("  ✓ browser: username(phone|email) → password → 2FA → require-phone")
    print("  ✓ registration: phone-create → phone-code → password")


def bind(admin: Admin) -> None:
    admin.call("PUT", "", {"browserFlow": BROWSER, "registrationFlow": REGISTRATION})
    realm = admin.get("")
    print(f"绑定：browser={realm['browserFlow']} registration={realm['registrationFlow']}")


def reset(admin: Admin) -> None:
    """丢弃自研流程，从内置流程重新复制。

    用于「流程里引用了一个已经从镜像里移除的 provider」：这时 Keycloak 连
    `/authentication/flows/<alias>/executions` 都返回 404（Could not find
    authenticator provider），没法逐条修，只能整条流程重建。
    """
    print("重置流程（存在悬空的 provider 引用）")
    admin.call("PUT", "", {"browserFlow": "browser", "registrationFlow": "registration"})
    for alias in (BROWSER, REGISTRATION):
        existing = flow(admin, alias)
        if existing:
            # 删除按 id，不是 alias。
            admin.call("DELETE", f"/authentication/flows/{q(existing['id'])}", expect=(204, 404))
            print(f"  - 删除 {alias}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="http://127.0.0.1:8280")
    parser.add_argument("--realm", default="innoscale")
    parser.add_argument("--user", default="admin")
    parser.add_argument("--password", default=os.environ.get("KC_ADMIN_PASSWORD", ""))
    parser.add_argument("--no-bind", action="store_true", help="只建流程，不改 realm 绑定")
    parser.add_argument("--reset", action="store_true", help="先从内置流程重建（清掉悬空引用）")
    args = parser.parse_args()
    if not args.password:
        parser.error("需要 --password 或 KC_ADMIN_PASSWORD")

    admin = Admin(args.base, args.realm, args.user, args.password)
    if args.reset:
        reset(admin)
    try:
        build_browser(admin)
    except RuntimeError as error:
        if "Could not find authenticator provider" not in str(error):
            raise
        reset(admin)
        build_browser(admin)
    build_registration(admin)
    verify(admin)
    if not args.no_bind:
        bind(admin)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

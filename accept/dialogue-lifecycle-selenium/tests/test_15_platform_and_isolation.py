"""平台隔离与稳定性单设剧本（U4 / U10 / U12 / U13 / U14）。

对照 docs/对话生命周期验收.md §2 与 §3：
- U4：切回已运行会话或连续 continue 同一会话时直接复用同沙箱/同 OpenCode 会话（不额外占坑、不无故冷启）；
- U10：底层沙箱意外消失（provider drift）时 open 退回 cold、continue 替换新沙箱，保留 COS 历史并续接上下文，且不泄露死 endpoint；
- U12：未登录（401）与跨租户账号 B 访问 A 会话（runtime GET/open/continue 返回 403+code、release 返回 404、`/api/sandbox/me` 隐藏）严格隔离；
- U13：平台容量满（503 `sandbox_capacity`）、熔断（503 `sandbox_circuit_open`）、沙箱关闭（503 `sandbox_disabled`）与创建超时（504 `timeout`）呈现可读提示、无 `creating` 占坑且恢复后重试可用；
- U14：中继密钥轮换（`rotate_relay_key`）后旧沙箱先保存检查点再回收，新沙箱签发新凭证且不泄露 `RELAY_KEY`，继续对话仍记历史。
"""

from __future__ import annotations

import pytest
from selenium.common.exceptions import ElementClickInterceptedException
from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.auth import _dismiss_onboarding, _mark_onboarding_skipped_for_user
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.platform_isolation, pytest.mark.requires_auth]


def _need_mock(cfg: AcceptConfig, what: str) -> None:
    if not cfg.mock_mode:
        pytest.skip(f"未执行：{what} 需要 Mock 控制面（ACCEPT_MOCK_MODE=1）制造可控状态")


def _sandbox_info(api: BrowserApi, session_id: str) -> dict | None:
    me = api.get("/api/sandbox/me")
    if not me.ok or not isinstance(me.body, dict):
        return None
    for item in me.body.get("sandboxes") or []:
        if item.get("sessionId") == session_id:
            return item
    return None


def _session_name_by_id(api: BrowserApi, workspace_id: str, session_id: str) -> str:
    sessions = (api.sessions(workspace_id).body or {}).get("sessions") or []
    return next(s["name"] for s in sessions if s["id"] == session_id)


def _ready_fresh(
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    chat: ChatApp,
) -> tuple[str, str]:
    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    sid = api.sessions(workspace_id).body["activeSessionId"]
    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled == "billing_rejected":
        pytest.skip("未执行：账户计费拒绝 continue")
    assert settled in {"ready", "app_loading"}, settled
    oc = api.runtime_get(workspace_id, sid).body["opencodeSessionId"]
    chat.wait_mounted()
    return sid, oc


def _click_retry_button(driver) -> None:
    locator = (
        By.XPATH,
        "//*[@data-testid='agent-runtime']//button[contains(.,'重试') or contains(.,'Retry')]",
    )
    btn = WebDriverWait(driver, 15).until(EC.element_to_be_clickable(locator))
    try:
        btn.click()
    except ElementClickInterceptedException:
        driver.execute_script("arguments[0].click()", btn)


def test_u4_reuse_active_sandbox_without_extra_slot(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    chat = ChatApp(driver)
    api.release_all_sandboxes()

    try:
        rail.ensure_at_least_n_sessions(2)

        rail.select_agent_session_by_index(0)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        s1 = api.sessions(workspace_id).body["activeSessionId"]
        chat.wait_mounted()
        chat.send_and_wait("请记住口令 REUSE-U4-A")

        rail.select_agent_session_by_index(1)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        s2 = api.sessions(workspace_id).body["activeSessionId"]
        chat.wait_mounted()
        assert s1 != s2

        oc_before = api.runtime_get(workspace_id, s1).body["opencodeSessionId"]
        sbx1_before = _sandbox_info(api, s1)
        assert sbx1_before and sbx1_before.get("sandboxId")
        ensure_before = (api.mock_state().body or {}).get("ensureCount") if cfg.mock_mode else None

        # 对已占 2 个并发名额中的 A 连续两次 continue，再通过 UI 切回 A：必须直接复用而非 429 或冷启。
        cont1 = api.runtime_continue(workspace_id, s1)
        cont2 = api.runtime_continue(workspace_id, s1)
        assert cont1.status == 200 and (cont1.body or {}).get("state") == "ready", cont1
        assert cont2.status == 200 and (cont2.body or {}).get("state") == "ready", cont2
        assert (cont1.body or {}).get("opencodeSessionId") == oc_before
        assert (cont2.body or {}).get("opencodeSessionId") == oc_before

        rail.select_agent_session_by_index(0)
        assert runtime.wait_ready(timeout=cfg.hot_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        sbx1_after = _sandbox_info(api, s1)
        sbx2_after = _sandbox_info(api, s2)
        assert sbx1_after and sbx1_after.get("sandboxId") == sbx1_before["sandboxId"]
        assert sbx2_after and sbx2_after.get("status") in {"bound", "busy"}
        assert api.runtime_get(workspace_id, s1).body["opencodeSessionId"] == oc_before

        if cfg.mock_mode:
            state = api.mock_state().body or {}
            assert state.get("ensureCount") == ensure_before
            yields = [
                e for e in (state.get("auditEvents") or [])
                if e.get("detail") == "quota_yield" and e.get("sessionId") in {s1, s2}
            ]
            assert not yields, f"reuse must not trigger quota_yield: {yields}"

        follow = chat.send_and_wait("口令是什么？")
        assert "REUSE-U4-A" in follow.assistant
        record(evidence, "U4 active sandbox reused", s1=s1, sandboxId=sbx1_after["sandboxId"], oc=oc_before)
    finally:
        api.release_all_sandboxes()


def test_u10_sandbox_drift_recovers_with_new_sandbox(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：Live 容器/AGS 漂移剧本请使用 ACCEPT_ENABLE_DRIFT=1 运行 tests/test_07_drift.py")

    chat = ChatApp(driver)
    api.release_all_sandboxes()
    try:
        sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
        target_name = _session_name_by_id(api, workspace_id, sid)
        chat.send_and_wait("请记住口令 DRIFT-U10-KEEP")

        old_sbx = _sandbox_info(api, sid)
        assert old_sbx and old_sbx.get("sandboxId")
        old_sbx_id = old_sbx["sandboxId"]

        killed = api.mock_control("kill_sandbox", sessionId=sid)
        assert killed.ok and (killed.body or {}).get("oldSandboxId") == old_sbx_id

        opened = api.runtime_open(workspace_id, sid)
        assert opened.status == 200 and (opened.body or {}).get("state") == "cold"
        assert "endpoint" not in (opened.text or "").lower()

        driver.refresh()
        rail.wait_ready()
        WebDriverWait(driver, 20).until(lambda d: target_name in rail.agent_session_names())
        if rail.active_agent_session_name() != target_name:
            rail.select_agent_session_by_name(target_name)
        runtime.wait_cold(timeout=cfg.hot_timeout_s)
        chat.wait_cold_echo(timeout=15)
        assert any("DRIFT-U10-KEEP" in u for u in chat.user_bubbles())

        runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        rt_after = api.runtime_get(workspace_id, sid)
        assert rt_after.status == 200 and (rt_after.body or {}).get("state") == "ready"
        assert "endpoint" not in (rt_after.text or "").lower()
        new_sbx = _sandbox_info(api, sid)
        assert new_sbx and new_sbx.get("sandboxId") != old_sbx_id
        assert new_sbx.get("status") in {"bound", "busy"}

        follow = chat.send_and_wait("口令是什么？")
        assert "DRIFT-U10-KEEP" in follow.assistant
        record(evidence, "U10 drift recovered", oldSandbox=old_sbx_id, newSandbox=new_sbx["sandboxId"])
    finally:
        api.release_all_sandboxes()


def test_u12_cross_tenant_and_unauthenticated_isolation(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U12（未登录 401 与跨用户 B 访问 A 统一 403/404 隔离）")
    chat = ChatApp(driver)
    api.release_all_sandboxes()

    try:
        sid_a, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
        target_name = _session_name_by_id(api, workspace_id, sid_a)
        chat.send_and_wait("请记住口令 SECRET-A-U12")
        sbx_a = _sandbox_info(api, sid_a)
        assert sbx_a and sbx_a.get("sandboxId")
        sbx_a_id = sbx_a["sandboxId"]

        # 1. 未登录请求必须返回 401
        assert api.mock_control("expire_session").ok
        assert api.runtime_get(workspace_id, sid_a).status == 401
        assert api.runtime_continue(workspace_id, sid_a).status == 401

        # 2. 切换至用户 B：看不到 A 的会话/沙箱，GET/open/continue 返回 403+code，release 返回 404
        assert api.mock_control("set_user", id="user_intruder_12", email="b12@innoscale.cn", name="越权测试B").ok
        _mark_onboarding_skipped_for_user(driver, "user_intruder_12")
        driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
        _dismiss_onboarding(driver)
        rail.wait_ready()

        WebDriverWait(driver, 15).until(lambda d: target_name not in rail.agent_session_names())
        b_sandboxes = (api.get("/api/sandbox/me").body or {}).get("sandboxes") or []
        assert not any(s.get("sessionId") == sid_a or s.get("sandboxId") == sbx_a_id for s in b_sandboxes)

        for call_name, res in [
            ("runtime_get", api.runtime_get(workspace_id, sid_a)),
            ("runtime_open", api.runtime_open(workspace_id, sid_a)),
            ("runtime_continue", api.runtime_continue(workspace_id, sid_a)),
        ]:
            assert res.status == 403, f"{call_name} must answer 403, got {res.status}"
            assert (res.body or {}).get("code") == "forbidden", f"{call_name} missing forbidden code: {res.body}"

        assert api.get_session(workspace_id, sid_a).status == 404
        rel = api.release(sid_a, force=True)
        assert rel.status == 404, f"foreign release must return 404, got {rel.status}"

        # 3. 验证前端对 403 forbidden 渲染无权访问面板（而不是接口未就绪）
        assert api.mock_control("set_scenario", scenario="forbidden").ok
        try:
            driver.refresh()
            assert runtime.wait_status("forbidden", timeout=20) == "forbidden"
            root_text = driver.find_element(*RuntimePage.ROOT).text
            assert "无权访问" in root_text, root_text
            assert "尚未就绪" not in root_text, root_text
        finally:
            api.mock_control("set_scenario", scenario="ok")

        # 4. 切回用户 A：A 的沙箱仍在且历史完好，未被 B 破坏
        assert api.mock_control("set_user", id="user_demo").ok
        driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
        rail.wait_ready()
        WebDriverWait(driver, 20).until(lambda d: target_name in rail.agent_session_names())
        if rail.active_agent_session_name() != target_name:
            rail.select_agent_session_by_name(target_name)
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        sbx_a_after = _sandbox_info(api, sid_a)
        assert sbx_a_after and sbx_a_after.get("sandboxId") == sbx_a_id
        assert sbx_a_after.get("status") in {"bound", "busy"}
        WebDriverWait(driver, 15).until(lambda d: any("SECRET-A-U12" in u for u in chat.user_bubbles()))
        record(evidence, "U12 tenant isolation verified", sessionA=sid_a, sandboxA=sbx_a_id)
    finally:
        api.mock_control("set_scenario", scenario="ok")
        api.mock_control("set_user", id="user_demo")
        api.release_all_sandboxes()


def test_u13_platform_refusals_are_readable_and_leave_no_creating_leak(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U13（平台容量 503 / 熔断 503 / 沙箱禁用 503 / 创建超时 504）")
    chat = ChatApp(driver)
    api.release_all_sandboxes()

    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    sid = api.sessions(workspace_id).body["activeSessionId"]
    ensure_before = (api.mock_state().body or {}).get("ensureCount")

    modes = [
        ("capacity", 503, "sandbox_capacity", ("quota_exceeded", "failed"), ("排队", "容量", "启动失败")),
        ("circuit_open", 503, "sandbox_circuit_open", ("failed",), ("启动失败", "熔断")),
        ("disabled", 503, "sandbox_disabled", ("failed",), ("启动失败", "关闭")),
        ("timeout", 504, "timeout", ("timeout",), ("超时",)),
    ]

    try:
        for mode, http_status, err_code, ui_statuses, expected_copies in modes:
            assert api.mock_control("set_platform_refusal", mode=mode).ok

            api_res = api.runtime_continue(workspace_id, sid)
            assert api_res.status == http_status, api_res
            assert (api_res.body or {}).get("code") == err_code, api_res

            runtime.click_continue()
            settled = runtime.wait_status(*ui_statuses, timeout=20)
            assert settled in ui_statuses

            root = driver.find_element(*RuntimePage.ROOT)
            assert any(copy in root.text for copy in expected_copies), (
                f"{mode}: none of {expected_copies!r} in {root.text!r}"
            )

            state_now = api.mock_state().body or {}
            assert state_now.get("ensureCount") == ensure_before
            assert not any(
                s.get("status") == "creating"
                for s in ((api.get("/api/sandbox/me").body or {}).get("sandboxes") or [])
            )

            _click_retry_button(driver)
            runtime.wait_cold(timeout=15)

        record(evidence, "U13 all 4 platform refusals verified", ensureCount=ensure_before)
    finally:
        api.mock_control("set_platform_refusal", mode=None)

    # 解除平台限制后点击 continue 恢复就绪并可正常对话
    runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    api.release_all_sandboxes()


def test_u14_relay_key_rotation_recycles_and_recovers_chat(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U14（Relay 密钥轮换后回收旧沙箱并生成新凭证继续对话）")
    chat = ChatApp(driver)
    api.release_all_sandboxes()

    try:
        sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
        target_name = _session_name_by_id(api, workspace_id, sid)
        chat.send_and_wait("请记住口令 RELAY-U14-SECRET")

        me1 = api.get("/api/sandbox/me")
        rt1 = api.runtime_get(workspace_id, sid)
        assert "RELAY_KEY" not in (me1.text or "")
        assert "RELAY_KEY" not in (rt1.text or "")

        sbx1 = _sandbox_info(api, sid)
        assert sbx1 and sbx1.get("sandboxId")
        old_sbx_id = sbx1["sandboxId"]
        old_key_id = sbx1.get("credentialKeyId")

        rot = api.mock_control("rotate_relay_key")
        assert rot.ok, rot
        assert sid in ((rot.body or {}).get("recycled") or [])
        new_key_id = (rot.body or {}).get("credentialKeyId")
        assert new_key_id and new_key_id != old_key_id

        sbx_recycled = _sandbox_info(api, sid)
        assert sbx_recycled and sbx_recycled.get("status") == "terminated"
        assert sbx_recycled.get("releaseReason") == "relay_key_rotated"
        assert sbx_recycled.get("last_checkpoint_id")

        driver.refresh()
        rail.wait_ready()
        WebDriverWait(driver, 20).until(lambda d: target_name in rail.agent_session_names())
        if rail.active_agent_session_name() != target_name:
            rail.select_agent_session_by_name(target_name)
        runtime.wait_cold(timeout=cfg.hot_timeout_s)
        chat.wait_cold_echo(timeout=15)
        assert any("RELAY-U14-SECRET" in u for u in chat.user_bubbles())

        runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        me2 = api.get("/api/sandbox/me")
        rt2 = api.runtime_get(workspace_id, sid)
        assert "RELAY_KEY" not in (me2.text or "")
        assert "RELAY_KEY" not in (rt2.text or "")

        sbx2 = _sandbox_info(api, sid)
        assert sbx2 and sbx2.get("sandboxId") != old_sbx_id
        assert sbx2.get("credentialKeyId") == new_key_id
        assert sbx2.get("status") in {"bound", "busy"}

        follow = chat.send_and_wait("口令是什么？")
        assert "RELAY-U14-SECRET" in follow.assistant
        record(
            evidence,
            "U14 relay key rotated cleanly",
            oldSandbox=old_sbx_id,
            newSandbox=sbx2["sandboxId"],
            oldKeyId=old_key_id,
            newKeyId=new_key_id,
        )
    finally:
        api.release_all_sandboxes()

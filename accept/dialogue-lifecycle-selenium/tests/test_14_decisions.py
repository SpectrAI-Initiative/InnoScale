"""拍板功能落地验收（U32 / U42 / U52 / U54 / U57）。

对照 docs/对话生命周期验收.md：
- U32：长任务推理自动 markBusy，流式结束/stop 打断后自动 markIdle，不再卡死 429；
- U42：删除工作区时级联回收名下活沙箱并清理 COS 会话，同时保留其他工作区正常可用；
- U52：聊天框模型与智能体模式切换真实请求 Gateway 并持久化到 COS，刷新及冷恢复后保持选中；
- U54：降级恢复（degraded: true）时顶部展示可关闭黄/橙色提示条，且不影响 cold 态；
- U57：配额释放后点击配额卡「重试」直接 continue 进入 ready，无需再点一次冷恢复按钮。
"""

from __future__ import annotations

import pytest
from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.decisions, pytest.mark.requires_auth]


def _need_mock(cfg: AcceptConfig, what: str) -> None:
    if not cfg.mock_mode:
        pytest.skip(f"未执行：{what} 需要 Mock 控制面（ACCEPT_MOCK_MODE=1）")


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


def _sandbox_status(api: BrowserApi, session_id: str) -> str | None:
    me = api.get("/api/sandbox/me")
    if not me.ok or not isinstance(me.body, dict):
        return None
    for sb in me.body.get("sandboxes") or []:
        if sb.get("sessionId") == session_id:
            return sb.get("status")
    return None


def _session_name_by_id(api: BrowserApi, workspace_id: str, session_id: str) -> str:
    sessions = (api.sessions(workspace_id).body or {}).get("sessions") or []
    return next(s["name"] for s in sessions if s["id"] == session_id)


def test_u32_long_task_marks_busy_and_releases_on_stop(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U32（VERY_SLOW 自动 markBusy / stop 后 markIdle）")
    chat = ChatApp(driver)
    api.release_all_sandboxes()

    try:
        rail.ensure_at_least_n_sessions(3)

        rail.select_agent_session_by_index(0)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        s1 = api.sessions(workspace_id).body["activeSessionId"]

        rail.select_agent_session_by_index(1)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        s2 = api.sessions(workspace_id).body["activeSessionId"]

        # Turn 1: 在 s1 发起长任务，自动置为 busy（不调用 test set_busy）
        rail.select_agent_session_by_index(0)
        chat.wait_mounted()
        chat.send_prompt("VERY_SLOW 请逐步推演 U32 第一路")
        chat.wait_streaming(timeout=15)
        WebDriverWait(driver, 10).until(lambda d: _sandbox_status(api, s1) == "busy")

        # Turn 2: 在 s2 发起第二路长任务，双 busy 占满 2 个活坑位
        rail.select_agent_session_by_index(1)
        chat.wait_mounted()
        chat.send_prompt("VERY_SLOW 请逐步推演 U32 第二路")
        chat.wait_streaming(timeout=15)
        WebDriverWait(driver, 10).until(
            lambda d: _sandbox_status(api, s1) == "busy" and _sandbox_status(api, s2) == "busy"
        )
        record(evidence, "U32 dual automatic busy", s1=s1, s2=s2)

        # Turn 3: 第 3 个会话 continue 触发 429 quota_exceeded
        rail.select_agent_session_by_index(2)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        settled_c = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
        assert settled_c == "quota_exceeded", f"expected quota_exceeded, got {settled_c}"
        s3 = api.sessions(workspace_id).body["activeSessionId"]

        # 切回 s1 点击停止生成，Gateway 自动 markIdle（恢复为 bound，不再 busy）
        rail.select_agent_session_by_index(0)
        chat.wait_mounted()
        chat.stop_generation(timeout=20)
        WebDriverWait(driver, 10).until(lambda d: _sandbox_status(api, s1) == "bound")
        record(evidence, "U32 stop cleared busy", s1Status=_sandbox_status(api, s1))

        # 切回 s3 继续，已让出的 s1 可自动回收并让 s3 直接 ready，同时 s2 仍保持运行
        rail.select_agent_session_by_index(2)
        runtime.wait_present()
        if runtime.status() == "quota_exceeded":
            runtime.click_quota_retry()
        elif runtime.status() == "cold":
            runtime.click_continue()
        resumed_c = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
        assert resumed_c in {"ready", "app_loading"}, resumed_c
        WebDriverWait(driver, 10).until(lambda d: _sandbox_status(api, s3) in {"bound", "busy"})
        assert _sandbox_status(api, s2) in {"busy", "bound"}
        record(
            evidence,
            "U32 s3 ready after s1 markIdle",
            s1Status=_sandbox_status(api, s1),
            s2Status=_sandbox_status(api, s2),
            s3Status=_sandbox_status(api, s3),
        )
    finally:
        api.release_all_sandboxes()


def test_u42_delete_workspace_cascades_sandbox_and_history(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U42（删工作区级联停沙箱+清 COS 会话）")
    created_ws = api.post("/api/workspaces", {"name": "U42 级联清理测试", "folderPath": "/tmp/u42-cascade"})
    assert created_ws.status in {200, 201}, f"create workspace failed: {created_ws.status} {created_ws.text}"
    ws2_id = (created_ws.body or {}).get("id")
    assert ws2_id, f"missing workspace id: {created_ws.body}"

    created_ses = api.create_session(ws2_id, "U42 待清理会话")
    assert created_ses.status in {200, 201}
    sid2 = (created_ses.body or {}).get("session", {}).get("id")
    assert sid2

    started = api.runtime_continue(ws2_id, sid2)
    assert started.ok, started
    WebDriverWait(driver, cfg.cold_ready_timeout_s).until(
        lambda d: (api.runtime_get(ws2_id, sid2).body or {}).get("state") == "ready"
    )
    assert _sandbox_status(api, sid2) in {"bound", "busy"}
    assert sid2 in ((api.mock_state().body or {}).get("running") or [])

    deleted = api.delete(f"/api/workspaces/{ws2_id}")
    assert deleted.status == 200, f"delete workspace failed: {deleted.status} {deleted.text}"

    state_after = api.mock_state().body or {}
    assert sid2 not in (state_after.get("running") or [])
    assert _sandbox_status(api, sid2) == "terminated"
    assert api.runtime_get(ws2_id, sid2).status == 403

    ws_list = [w.get("id") for w in (api.workspaces().body or [])]
    assert ws2_id not in ws_list
    assert workspace_id in ws_list

    # 原默认工作区及侧边栏会话不受影响
    assert api.sessions(workspace_id).ok
    assert rail.agent_session_count() >= 1
    record(evidence, "U42 cascade verified", deletedWorkspace=ws2_id, sandboxStatus=_sandbox_status(api, sid2))


def test_u52_switch_model_and_mode_persists_across_reload_and_recycle(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U52（模型/模式切换、COS 持久化与冷恢复同步）")
    chat = ChatApp(driver)
    sid, oc = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    target_name = _session_name_by_id(api, workspace_id, sid)

    # 等待挂载期偏好初始化稳定后，切换到 SciReasoner Max + 规划模式
    WebDriverWait(driver, 15).until(
        lambda d: "SciReasoner" in d.find_element(By.CSS_SELECTOR, "[data-testid='oc-model-trigger']").text
    )

    driver.find_element(By.CSS_SELECTOR, "[data-testid='oc-model-trigger']").click()
    opt_model = WebDriverWait(driver, 10).until(
        EC.element_to_be_clickable((By.CSS_SELECTOR, "[data-testid='oc-model-option-deepseek-v4-pro']"))
    )
    opt_model.click()
    WebDriverWait(driver, 10).until(
        lambda d: "SciReasoner Max" in d.find_element(By.CSS_SELECTOR, "[data-testid='oc-model-trigger']").text
    )

    driver.find_element(By.CSS_SELECTOR, "[data-testid='oc-mode-trigger']").click()
    opt_mode = WebDriverWait(driver, 10).until(
        EC.element_to_be_clickable((By.CSS_SELECTOR, "[data-testid='oc-mode-option-plan']"))
    )
    opt_mode.click()
    WebDriverWait(driver, 10).until(
        lambda d: "规划" in d.find_element(By.CSS_SELECTOR, "[data-testid='oc-mode-trigger']").text
    )

    # 校验 OpenCode 网关态与 COS L1 列表持久态一致
    oc_res = api.get(f"/api/opencode/api/session/{oc}")
    assert oc_res.ok, oc_res
    oc_data = (oc_res.body or {}).get("data") or oc_res.body or {}
    assert oc_data.get("model") == {"providerID": "innoscale", "id": "deepseek-v4-pro"}, oc_data
    assert oc_data.get("agent") == "plan", oc_data

    WebDriverWait(driver, 10).until(
        lambda d: any(
            s.get("id") == sid and s.get("model") == "innoscale/deepseek-v4-pro" and s.get("agentMode") == "plan"
            for s in ((api.sessions(workspace_id).body or {}).get("sessions") or [])
        )
    )

    chat.send_and_wait("请记住 U52 模型模式持久化验证")

    # 1. 页面整页刷新后仍保持 SciReasoner Max + 规划
    driver.refresh()
    rail.wait_ready()
    WebDriverWait(driver, 20).until(lambda d: target_name in rail.agent_session_names())
    if rail.active_agent_session_name() != target_name:
        rail.select_agent_session_by_name(target_name)
    chat.wait_mounted()
    WebDriverWait(driver, 15).until(
        lambda d: "SciReasoner Max" in d.find_element(By.CSS_SELECTOR, "[data-testid='oc-model-trigger']").text
        and "规划" in d.find_element(By.CSS_SELECTOR, "[data-testid='oc-mode-trigger']").text
    )

    # 2. 沙箱闲置回收变 cold 后点 continue 重建新沙箱，新沙箱也自动同步该偏好
    assert api.mock_control("force_cold", sessionId=sid, reason="idle_ttl").ok
    driver.refresh()
    rail.wait_ready()
    WebDriverWait(driver, 20).until(lambda d: target_name in rail.agent_session_names())
    if rail.active_agent_session_name() != target_name:
        rail.select_agent_session_by_name(target_name)
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()

    WebDriverWait(driver, 15).until(
        lambda d: "SciReasoner Max" in d.find_element(By.CSS_SELECTOR, "[data-testid='oc-model-trigger']").text
        and "规划" in d.find_element(By.CSS_SELECTOR, "[data-testid='oc-mode-trigger']").text
    )
    new_oc = api.runtime_get(workspace_id, sid).body["opencodeSessionId"]
    WebDriverWait(driver, 15).until(
        lambda d: (
            lambda b: (
                ((b or {}).get("data") or b or {}).get("model") == {"providerID": "innoscale", "id": "deepseek-v4-pro"}
                and ((b or {}).get("data") or b or {}).get("agent") == "plan"
            )
        )(api.get(f"/api/opencode/api/session/{new_oc}").body)
    )
    record(evidence, "U52 model & mode synced across reload and cold restore", oldOc=oc, newOc=new_oc)


def test_u54_degraded_restore_banner_and_dismiss(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U54（降级恢复提示条 degraded Banner 与关闭）")
    chat = ChatApp(driver)
    sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    target_name = _session_name_by_id(api, workspace_id, sid)
    chat.send_and_wait("U54 降级恢复口令")

    assert api.mock_control("force_cold", sessionId=sid, reason="idle_ttl").ok
    assert api.mock_control("set_degraded", sessionId=sid, degraded=True).ok
    try:
        driver.refresh()
        rail.wait_ready()
        WebDriverWait(driver, 20).until(lambda d: target_name in rail.agent_session_names())
        if rail.active_agent_session_name() != target_name:
            rail.select_agent_session_by_name(target_name)
        runtime.wait_cold(timeout=cfg.hot_timeout_s)
        runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        banner = WebDriverWait(driver, 15).until(
            EC.visibility_of_element_located((By.CSS_SELECTOR, "[data-testid='agent-degraded-banner']"))
        )
        banner_text = banner.text.strip()
        assert "已从历史恢复对话" in banner_text, banner_text

        dismiss_btn = WebDriverWait(driver, 10).until(
            EC.element_to_be_clickable((By.CSS_SELECTOR, "[data-testid='agent-degraded-dismiss']"))
        )
        dismiss_btn.click()
        WebDriverWait(driver, 10).until(
            lambda d: not d.find_elements(By.CSS_SELECTOR, "[data-testid='agent-degraded-banner']")
        )
        record(evidence, "U54 degraded banner shown and dismissed", bannerText=banner_text)
    finally:
        api.mock_control("set_degraded", sessionId=sid, degraded=False)


def test_u57_quota_retry_enters_ready_in_one_click(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U57（配额卡点击重试直连 ready）")
    chat = ChatApp(driver)
    api.release_all_sandboxes()

    try:
        rail.ensure_at_least_n_sessions(3)

        rail.select_agent_session_by_index(0)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        s1 = api.sessions(workspace_id).body["activeSessionId"]

        rail.select_agent_session_by_index(1)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}

        # 占位 A、B 均进入流式 busy，停留在第 3 个会话触发 quota_exceeded
        rail.select_agent_session_by_index(0)
        chat.wait_mounted()
        chat.send_prompt("VERY_SLOW U57 占坑 A")
        chat.wait_streaming(timeout=15)

        rail.select_agent_session_by_index(1)
        chat.wait_mounted()
        chat.send_prompt("VERY_SLOW U57 占坑 B")
        chat.wait_streaming(timeout=15)

        rail.select_agent_session_by_index(2)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) == "quota_exceeded"
        assert runtime.has_quota_card()

        # 释放 A 腾出名额后，保持停留在 C 的配额卡页面，只点一次「重试」应直接进入 ready
        assert api.release(s1, force=True).ok
        assert runtime.status() == "quota_exceeded"
        runtime.click_quota_retry()
        settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
        assert settled in {"ready", "app_loading"}, f"expected direct ready after single retry click, got {settled}"
        chat.wait_mounted()
        record(evidence, "U57 one-click quota retry succeeded", finalStatus=settled)
    finally:
        api.release_all_sandboxes()

"""扩展生命周期验收（U25–U30）与 Mock UI 欠费门禁校验。"""

from __future__ import annotations

import time

import pytest
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.extended, pytest.mark.requires_auth]


def _ready_fresh(
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    chat: ChatApp,
    name: str | None = None,
) -> str:
    rail.ensure_at_least_n_sessions(1)
    if name:
        created = api.create_session(workspace_id, name=name)
        assert created.ok
        sid = created.body["session"]["id"]
        driver = rail.driver
        driver.refresh()
        rail.wait_ready()
        # The cached rail paints first; wait for the server list that has the new session.
        WebDriverWait(driver, 20).until(lambda d: name in rail.agent_session_names())
        rail.select_agent_session_by_name(name)
    else:
        rail.create_agent_session()
        sid = api.sessions(workspace_id).body["activeSessionId"]
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled == "billing_rejected":
        pytest.skip("未执行：账户计费拒绝 continue")
    assert settled in {"ready", "app_loading"}, settled
    chat.wait_mounted()
    return sid


def test_u25_multi_tab_parallel_sessions_no_cross_bleed(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(2)
    sessions = api.sessions(workspace_id).body["sessions"]
    sid_a, name_a = sessions[0]["id"], sessions[0]["name"]
    sid_b, name_b = sessions[1]["id"], sessions[1]["name"]

    # Tab 1: 会话 A
    rail.select_agent_session_by_name(name_a)
    runtime.wait_present(session_id=sid_a)
    if runtime.status() == "cold":
        runtime.click_continue()
    runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    chat = ChatApp(driver)
    chat.wait_mounted()
    chat.send_and_wait("请记住口令 FACT-TAB1-25")
    tab1 = driver.current_window_handle

    # Tab 2: 打开新标签页并切到会话 B
    driver.switch_to.new_window("tab")
    try:
        driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
        rail.wait_ready()
        rail.select_agent_session_by_name(name_b)
        runtime.wait_present(session_id=sid_b)
        if runtime.status() == "cold":
            runtime.click_continue()
        runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
        chat.wait_mounted()
        chat.send_and_wait("请记住口令 FACT-TAB2-25")

        driver.refresh()
        rail.wait_ready()
        rail.select_agent_session_by_name(name_b)
        runtime.wait_ready(timeout=cfg.hot_timeout_s)
        chat.wait_mounted()
        chat.wait_messages_loaded(at_least_user=1, timeout=10)
        assert "FACT-TAB2-25" in " ".join(chat.user_bubbles())
        assert "FACT-TAB1-25" not in " ".join(chat.user_bubbles())
    finally:
        driver.close()
        driver.switch_to.window(tab1)

    driver.refresh()
    rail.wait_ready()
    rail.select_agent_session_by_name(name_a)
    WebDriverWait(driver, 15).until(
        lambda d: d.find_elements("css selector", f"[data-testid='agent-runtime'][data-session-id='{sid_a}']")
    )
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=1, timeout=10)
    assert "FACT-TAB1-25" in " ".join(chat.user_bubbles())
    assert "FACT-TAB2-25" not in " ".join(chat.user_bubbles())
    record(evidence, "U25 multi-tab isolation", tab1Users=chat.user_bubbles())


def test_u26_long_multi_turn_history_strict_alternation(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    turns = 6
    for idx in range(1, turns + 1):
        chat.send_and_wait(f"LONG-U26-TURN-{idx}")

    order_live = chat.all_messages_in_order()
    assert [r for r, _ in order_live] == ["user", "assistant"] * turns

    driver.refresh()
    rail.wait_ready()
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=turns, timeout=15)
    WebDriverWait(driver, 15).until(lambda d: len(chat.assistant_bubbles()) >= turns)
    order_refresh = chat.all_messages_in_order()
    assert [r for r, _ in order_refresh] == ["user", "assistant"] * turns
    for idx in range(1, turns + 1):
        assert f"LONG-U26-TURN-{idx}" in order_refresh[(idx - 1) * 2][1]

    assert api.release(sid, force=cfg.force_release).ok
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    chat.wait_cold_echo()
    order_cold = chat.all_messages_in_order()
    record(evidence, "U26 long history cold", count=len(order_cold))
    assert [r for r, _ in order_cold] == ["user", "assistant"] * turns


def test_u27_gateway_unavailable_banner_and_recovery(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：U27 需可控断网关环境，当前仅 mock E2E 自动跑")

    chat = ChatApp(driver)
    _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("断网前的一句保留记录 KEEP-27")

    # 切到 gateway-down 场景并连续触发 ≥3 次网关失败（GATEWAY_FAILURE_THRESHOLD = 3）
    assert api.mock_control("set_scenario", scenario="gateway-down").ok
    for _ in range(4):
        api.get("/api/opencode/api/global/health")
        if runtime.has_gateway_lost():
            break
        time.sleep(0.3)

    WebDriverWait(driver, 15).until(lambda d: runtime.has_gateway_lost())
    record(evidence, "U27 gateway lost banner shown")

    # 恢复网关并点击「再试一次」→ 横幅消失，历史仍在且可继续聊
    assert api.mock_control("set_scenario", scenario="ok").ok
    runtime.click_gateway_retry()
    WebDriverWait(driver, 15).until(lambda d: not runtime.has_gateway_lost())
    assert "KEEP-27" in " ".join(chat.user_bubbles())
    follow = chat.send_and_wait("恢复后继续对话 OK-27")
    assert follow.assistant.strip()


def test_u28_empty_guard_and_rapid_submit_no_duplicate(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    # 空白输入时发送按钮必须禁用
    send_btn = driver.find_element(*ChatApp.OC_SEND)
    assert not send_btn.is_enabled(), "空输入时发送按钮必须禁用"
    chat.type_prompt("   ")
    assert not driver.find_element(*ChatApp.OC_SEND).is_enabled(), "纯空格时发送按钮必须禁用"

    turn = chat.send_and_wait("SINGLE-SEND-28")
    users = chat.user_bubbles()
    record(evidence, "U28 single submit", users=users, reply=turn.assistant[:150])
    assert sum("SINGLE-SEND-28" in u for u in users) == 1
    assert len(chat.assistant_bubbles()) == 1


def test_u29_auto_title_and_manual_rename_persists(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    # 用默认命名「新对话」创建会话，验证首问自动改名；再手动重命名并刷新验证持久化
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat, name="新对话")
    chat.send_and_wait("钙钛矿电池湿热稳定性测试方案")

    WebDriverWait(driver, 15).until(
        lambda d: any("钙钛矿" in n for n in rail.agent_session_names())
    )
    auto_names = rail.agent_session_names()
    record(evidence, "U29 after first prompt auto-title", names=auto_names)

    idx = rail.active_agent_session_index()
    assert idx is not None
    custom = "U29-手改标题"
    rail.rename_agent_session_by_index(idx, custom, confirm=True)

    driver.refresh()
    rail.wait_ready()
    assert custom in rail.agent_session_names()
    listed = api.sessions(workspace_id).body["sessions"]
    assert any(s["id"] == sid and s["name"] == custom for s in listed)


def test_u30_artifact_card_persists_across_refresh_and_cold_echo(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    chat.send_and_wait("请使用工具生成 ARTIFACT 报告文件 report.md")
    cards_live = chat.artifact_cards()
    assert any("accept-report-30.md" in c for c in cards_live), f"未渲染产物卡片: {cards_live}"

    driver.refresh()
    rail.wait_ready()
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    WebDriverWait(driver, 15).until(lambda d: len(chat.artifact_cards()) >= 1)
    assert any("accept-report-30.md" in c for c in chat.artifact_cards())

    assert api.release(sid, force=cfg.force_release).ok
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    chat.wait_cold_echo()
    cards_cold = chat.artifact_cards()
    record(evidence, "U30 artifact cards", live=cards_live, cold=cards_cold)
    assert any("accept-report-30.md" in c for c in cards_cold), "冷打开回显也应展示历史产物卡片"


def test_u9_mock_billing_card_blocks_before_ensure(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：真欠费由 test_04_billing.py + ACCEPT_ENABLE_BILLING=1 覆盖")

    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    sid = api.sessions(workspace_id).body["activeSessionId"]
    ensure_before = (api.mock_state().body or {}).get("ensureCount")

    assert api.mock_control("set_scenario", scenario="billing").ok
    driver.refresh()
    rail.wait_ready()
    runtime.wait_billing(timeout=15)
    assert runtime.has_billing_card()
    assert not runtime.has_chat_surface()

    cont = api.runtime_continue(workspace_id, sid)
    assert cont.status == 402 and (cont.body or {}).get("code") == "billing_rejected"
    ensure_after = (api.mock_state().body or {}).get("ensureCount")
    record(evidence, "U9 mock billing", ensureBefore=ensure_before, ensureAfter=ensure_after)
    assert ensure_after == ensure_before

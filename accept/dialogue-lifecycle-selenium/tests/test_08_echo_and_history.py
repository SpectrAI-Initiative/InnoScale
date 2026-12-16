"""对话回显与基于历史续问（U15、U16、U19、U20、U21、U22）。"""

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

pytestmark = [pytest.mark.echo, pytest.mark.history, pytest.mark.requires_auth]


def _start_fresh_ready(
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
    session_id = api.sessions(workspace_id).body["activeSessionId"]
    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled == "billing_rejected":
        pytest.skip("未执行：账户计费拒绝 continue")
    assert settled in {"ready", "app_loading"}, settled
    oc = api.runtime_get(workspace_id, session_id).body["opencodeSessionId"]
    chat.wait_mounted()
    return session_id, oc


def test_u15_cold_open_echoes_cos_history_without_starting_sandbox(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    session_id, _ = _start_fresh_ready(cfg, api, workspace_id, rail, runtime, chat)
    marker = f"ECHO-15-{int(time.time()) % 10000}"
    chat.send_and_wait(f"请使用工具检查 README.md 并记住 {marker}")

    assert api.release(session_id, force=cfg.force_release).ok
    ensure_before = (api.mock_state().body or {}).get("ensureCount") if cfg.mock_mode else None
    live_before = [
        s for s in ((api.get("/api/sandbox/me").body or {}).get("sandboxes") or [])
        if s.get("status") in ("creating", "bound", "busy")
    ]

    # 冷打开（刷新重新进入该 cold 会话，不点继续）
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    chat.wait_cold_echo()
    assert not runtime.has_native_chat(), "cold 不得挂运行态对话面"
    assert not runtime.has_opencode_slot(), "cold 不得挂官方 App"

    users = chat.user_bubbles()
    assistants = chat.assistant_bubbles()
    record(evidence, "U15 cold echo", users=users, assistants=assistants)
    assert any(marker in u for u in users), f"COS 用户消息未回显: {users}"
    assert len(assistants) >= 1 and assistants[0].strip(), "COS 助手回复未回显"

    opened = api.runtime_open(workspace_id, session_id)
    assert opened.ok and opened.body.get("state") == "cold"

    live_after = [
        s for s in ((api.get("/api/sandbox/me").body or {}).get("sandboxes") or [])
        if s.get("status") in ("creating", "bound", "busy")
    ]
    assert len(live_after) == len(live_before), "冷打开不得新起沙箱"
    if cfg.mock_mode:
        ensure_after = (api.mock_state().body or {}).get("ensureCount")
        assert ensure_after == ensure_before, f"冷打开不得调用 ensure: {ensure_before} -> {ensure_after}"


def test_u16_hot_refresh_preserves_order_and_no_duplicates(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    session_id, _ = _start_fresh_ready(cfg, api, workspace_id, rail, runtime, chat)

    chat.send_and_wait("TURN-16-A：请记住第一步结论")
    chat.send_and_wait("TURN-16-B：请使用工具核对第二步")
    before_order = chat.all_messages_in_order()
    assert len(before_order) == 4

    driver.refresh()
    rail.wait_ready()
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=2, timeout=15)
    WebDriverWait(driver, 15).until(lambda d: len(chat.assistant_bubbles()) >= 2 and not chat.is_streaming())

    after_order = chat.all_messages_in_order()
    record(evidence, "U16 hot refresh order", before=before_order, after=after_order)
    assert [r for r, _ in after_order] == ["user", "assistant", "user", "assistant"]
    assert "TURN-16-A" in after_order[0][1]
    assert "TURN-16-B" in after_order[2][1]
    assert sum("TURN-16-A" in txt for role, txt in after_order if role == "user") == 1, "不得重复出现同一消息"
    assert not chat.is_streaming(), "刷新后已结束回合不得卡在思考中"
    api.release(session_id, force=True)


def test_u19_hot_followup_remembers_context_same_session(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    session_id, oc_before = _start_fresh_ready(cfg, api, workspace_id, rail, runtime, chat)

    chat.send_and_wait("请记住口令 ALPHA-19，之后只回答口令本身")
    follow = chat.send_and_wait("口令是什么？")
    oc_after = api.runtime_get(workspace_id, session_id).body["opencodeSessionId"]
    record(evidence, "U19 hot followup", reply=follow.assistant, ocBefore=oc_before, ocAfter=oc_after)

    assert "ALPHA-19" in follow.assistant, f"热路径续问未带出上下文口令: {follow.assistant}"
    assert oc_after == oc_before, "续问必须复用同一 opencodeSessionId"
    assert len(chat.user_bubbles()) == 2
    api.release(session_id, force=True)


def test_u20_cold_continue_and_quota_yield_followup(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    session_id, oc_before = _start_fresh_ready(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("请记住口令 BETA-20")

    # 1) 主动释放 → 冷打开回显 → continue 后直接追问
    assert api.release(session_id, force=cfg.force_release).ok
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    chat.wait_cold_echo()
    assert "BETA-20" in " ".join(chat.user_bubbles())

    runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    follow1 = chat.send_and_wait("口令是什么？")
    record(evidence, "U20 after release continue", reply=follow1.assistant)
    assert "BETA-20" in follow1.assistant
    assert api.runtime_get(workspace_id, session_id).body["opencodeSessionId"] == oc_before

    # 2) U2 变体：被另两台空闲挤出（quota_yield）后，再 continue 回来仍能答对口令
    rail.ensure_at_least_n_sessions(3)
    other_indices = [
        i for i, item in enumerate(rail.agent_session_items())
        if "cur" not in (item.get_attribute("class") or "")
    ][:2]
    for idx in other_indices:
        rail.select_agent_session_by_index(idx)
        runtime.wait_present()
        if runtime.status() == "cold":
            runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}

    rail.select_agent_session_by_name(
        next(s["name"] for s in api.sessions(workspace_id).body["sessions"] if s["id"] == session_id)
    )
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    follow2 = chat.send_and_wait("口令是什么？")
    record(evidence, "U20 after quota_yield resume", reply=follow2.assistant)
    assert "BETA-20" in follow2.assistant


def test_u21_cos_seed_longer_than_live_window_merges(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：U21 构造短直播窗口需 mock control 注入（前端单测 message-order.test.ts 已覆盖）")

    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    session_id = api.sessions(workspace_id).body["activeSessionId"]

    now_ms = int(time.time() * 1000) - 60_000
    seeded = [
        {"id": "u21-1", "sessionID": f"oc_{session_id}", "role": "user", "time": {"created": now_ms + 100, "completed": now_ms + 100}, "parts": [{"id": "p1", "type": "text", "text": "OLD-HIST-1"}]},
        {"id": "a21-1", "sessionID": f"oc_{session_id}", "role": "assistant", "time": {"created": now_ms + 200, "completed": now_ms + 300}, "finish": "stop", "parts": [{"id": "p2", "type": "text", "text": "ANS-HIST-1"}]},
        {"id": "u21-2", "sessionID": f"oc_{session_id}", "role": "user", "time": {"created": now_ms + 400, "completed": now_ms + 400}, "parts": [{"id": "p3", "type": "text", "text": "OLD-HIST-2"}]},
        {"id": "a21-2", "sessionID": f"oc_{session_id}", "role": "assistant", "time": {"created": now_ms + 500, "completed": now_ms + 600}, "finish": "stop", "parts": [{"id": "p4", "type": "text", "text": "ANS-HIST-2"}]},
        {"id": "u21-3", "sessionID": f"oc_{session_id}", "role": "user", "time": {"created": now_ms + 700, "completed": now_ms + 700}, "parts": [{"id": "p5", "type": "text", "text": "OLD-HIST-3"}]},
        {"id": "a21-3", "sessionID": f"oc_{session_id}", "role": "assistant", "time": {"created": now_ms + 800, "completed": now_ms + 900}, "finish": "stop", "parts": [{"id": "p6", "type": "text", "text": "ANS-HIST-3"}]},
    ]
    # Gateway 直播只返回最新 2 条（第 3 轮），COS 拥有全部 6 条
    assert api.mock_control("seed_cos", sessionId=session_id, messages=seeded, liveWindowLimit=2).ok

    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    chat = ChatApp(driver)
    chat.wait_cold_echo()
    assert len(chat.user_bubbles()) == 3

    runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=3, timeout=15)
    # 即使 Gateway 轮询窗口更短，旧 3 轮仍不得被截断
    time.sleep(2.5)
    users_before = chat.user_bubbles()
    assert ["OLD-HIST-1", "OLD-HIST-2", "OLD-HIST-3"] == users_before, f"COS 种子被直播短窗吞掉: {users_before}"

    # 再发第 4 轮，接在末尾
    chat.send_and_wait("NEW-TURN-21")
    order = chat.all_messages_in_order()
    record(evidence, "U21 merged order", order=order)
    assert [r for r, _ in order] == ["user", "assistant"] * 4
    assert order[0][1] == "OLD-HIST-1" and "NEW-TURN-21" in order[6][1]


def test_u22_tool_turn_echo_followup_and_cold_open(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    chat = ChatApp(driver)
    session_id, _ = _start_fresh_ready(cfg, api, workspace_id, rail, runtime, chat)

    turn1 = chat.send_and_wait("请运行工具 shell 检查 README.md 并输出标记")
    steps = chat.tool_steps()
    assert steps, "工具回合必须渲染工具步骤卡"
    assert "TOOL_MARK_22" in turn1.assistant or "README" in turn1.assistant

    follow = chat.send_and_wait("刚才工具输出确认了什么？")
    assert follow.assistant.strip()

    assert api.release(session_id, force=cfg.force_release).ok
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    chat.wait_cold_echo()
    cold_steps = chat.tool_steps()
    cold_answers = chat.assistant_bubbles()
    record(evidence, "U22 cold echo with tool", coldSteps=cold_steps, coldAnswers=cold_answers)
    assert cold_steps, "释放后冷打开仍应回显工具步骤或执行过程"
    assert any("TOOL_MARK_22" in a or "README" in a for a in cold_answers)

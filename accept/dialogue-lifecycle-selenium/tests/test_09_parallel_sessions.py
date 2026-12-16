"""并行切换与并行推理（U17、U18）。"""

from __future__ import annotations

import pytest
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.parallel, pytest.mark.requires_auth]


def _ready_session_at(
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    index: int,
) -> tuple[str, str, str]:
    rail.select_agent_session_by_index(index)
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled == "billing_rejected":
        pytest.skip("未执行：账户计费拒绝 continue")
    assert settled in {"ready", "app_loading"}, settled
    sessions = api.sessions(workspace_id).body["sessions"]
    sid = sessions[index]["id"]
    name = sessions[index]["name"]
    oc = api.runtime_get(workspace_id, sid).body["opencodeSessionId"]
    return sid, name, oc


def test_u17_parallel_ab_switch_no_bubble_or_context_cross_bleed(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(2)
    sid_a, name_a, oc_a = _ready_session_at(cfg, api, workspace_id, rail, runtime, 0)
    chat = ChatApp(driver)
    chat.wait_mounted()
    chat.send_and_wait("请记住口令 PARA-A-1")

    sid_b, name_b, oc_b = _ready_session_at(cfg, api, workspace_id, rail, runtime, 1)
    assert sid_a != sid_b and oc_a != oc_b
    chat.wait_mounted()
    # B 面板不得出现 A 的气泡
    assert "PARA-A-1" not in " ".join(chat.user_bubbles()), "A 的消息串进 B 面板"
    chat.send_and_wait("请记住口令 PARA-B-1")

    # 切回 A 续问 → 只能答出 PARA-A-1，不能串成 PARA-B-1
    rail.select_agent_session_by_name(name_a)
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=1, timeout=10)
    a_users = " ".join(chat.user_bubbles())
    assert "PARA-A-1" in a_users and "PARA-B-1" not in a_users
    follow_a = chat.send_and_wait("口令是什么？")
    assert "PARA-A-1" in follow_a.assistant and "PARA-B-1" not in follow_a.assistant

    # 切回 B 续问 → 只能答出 PARA-B-1，且各自 opencodeSessionId 不变
    rail.select_agent_session_by_name(name_b)
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=1, timeout=10)
    b_users = " ".join(chat.user_bubbles())
    assert "PARA-B-1" in b_users and "PARA-A-1" not in b_users
    follow_b = chat.send_and_wait("口令是什么？")
    assert "PARA-B-1" in follow_b.assistant and "PARA-A-1" not in follow_b.assistant

    assert api.runtime_get(workspace_id, sid_a).body["opencodeSessionId"] == oc_a
    assert api.runtime_get(workspace_id, sid_b).body["opencodeSessionId"] == oc_b
    record(evidence, "U17 parallel switch", followA=follow_a.assistant[:150], followB=follow_b.assistant[:150])


def test_u18_one_busy_other_usable_without_cancelling_first(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：U18 需稳定长流式窗口（SLOW_STREAM），当前仅 mock E2E 自动跑")

    rail.ensure_at_least_n_sessions(2)
    sid_a, name_a, _ = _ready_session_at(cfg, api, workspace_id, rail, runtime, 0)
    sid_b, name_b, _ = _ready_session_at(cfg, api, workspace_id, rail, runtime, 1)

    # 在 A 发起长推理
    rail.select_agent_session_by_name(name_a)
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat = ChatApp(driver)
    chat.wait_mounted()
    chat.send_prompt("SLOW_STREAM 长输出并行任务 A")
    chat.wait_streaming(timeout=10)

    # 在 A 未结束时切到 B：B 面板干净且可正常发短问并完成
    rail.select_agent_session_by_name(name_b)
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    assert "SLOW_STREAM" not in " ".join(chat.user_bubbles()), "A 的流式/消息不得串入 B"
    b_turn = chat.send_and_wait("短问 PARALLEL-B-OK")
    assert "PARALLEL-B-OK" in " ".join(chat.user_bubbles())
    assert b_turn.assistant.strip()

    # 切回 A：A 的回合未因切走而被取消，最终完整落地
    rail.select_agent_session_by_name(name_a)
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    WebDriverWait(driver, 30).until(
        lambda d: not chat.is_streaming() and len(chat.assistant_bubbles()) >= 1
    )
    a_reply = chat.assistant_bubbles()[-1]
    record(evidence, "U18 A survived switch", aReply=a_reply[:200], bReply=b_turn.assistant[:200])
    assert "任务已完整结束" in a_reply or len(a_reply) > 20
    assert "PARALLEL-B-OK" not in " ".join(chat.user_bubbles())

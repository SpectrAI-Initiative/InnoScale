"""生成中停止再续（U23）与生成中补充提问 steer（U24）。"""

from __future__ import annotations

import pytest
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.stop, pytest.mark.steer, pytest.mark.requires_auth]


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


def test_u23_stop_generation_preserves_partial_and_allows_clean_followup(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：U23 需稳定流式窗口（SLOW_STREAM），当前仅 mock E2E 自动跑")

    chat = ChatApp(driver)
    sid, oc = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    chat.send_prompt("SLOW_STREAM 请生成长回答，我会中途停止")
    chat.wait_streaming(timeout=10)
    # 等待至少收到部分内容或进入流式生成中
    WebDriverWait(driver, 10).until(lambda d: len(chat.assistant_bubbles()) >= 1)

    chat.stop_generation(timeout=20)
    assert not chat.is_streaming(), "停止后不得继续处于 streaming/busy"
    assert not chat.has_steer_confirm(), "停止后 steer 确认框不得残留打开"

    # 停止后已发用户消息与部分内容不被整段清空，且立刻发下一句不得误弹 steer 确认框
    users_after_stop = chat.user_bubbles()
    assert len(users_after_stop) == 1
    next_turn = chat.send_and_wait("STOP-AFTER-23：请给出简短新回答")
    assert not chat.has_steer_confirm(), "停止后再提问不得误走 steer 确认框"
    assert "STOP-AFTER-23" in " ".join(chat.user_bubbles())
    assert next_turn.assistant.strip()
    assert api.runtime_get(workspace_id, sid).body["opencodeSessionId"] == oc
    record(evidence, "U23 stop and continue", users=chat.user_bubbles(), lastReply=next_turn.assistant[:200])


def test_u24_steer_confirm_cancel_then_insert_then_idle_bypass(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：U24 需稳定流式窗口（SLOW_STREAM），当前仅 mock E2E 自动跑")

    chat = ChatApp(driver)
    sid, oc_before = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    # 1) 发起长流式回合
    chat.send_prompt("SLOW_STREAM 开始长分析")
    chat.wait_streaming(timeout=10)

    # 2) 流式中提交补充提问 → 弹出 steer 确认框；取消不投递、原回合继续
    dialog_text = chat.trigger_steer_dialog("STEER-CANCEL-24")
    assert (
        "当前任务还在进行中" in dialog_text
        or "当前回答还在进行中" in dialog_text
        or "still running" in dialog_text.lower()
        or "still streaming" in dialog_text.lower()
    )
    assert "STEER-CANCEL-24" not in " ".join(chat.user_bubbles()), "未确认前补充句不得写入时间线"

    chat.cancel_steer()
    assert not chat.has_steer_confirm()
    assert "STEER-CANCEL-24" not in " ".join(chat.user_bubbles()), "取消后不得发送补充句"
    assert chat.is_streaming(), "取消后原回合应继续流式"

    # 3) 再次在流式中输入含 STEER-24 的补充并点击确认插入
    chat.trigger_steer_dialog("STEER-24 请补充风险评估")
    chat.confirm_steer()
    chat.wait_turn_settled(min_users=2, min_assistants=1, timeout=45)

    users = chat.user_bubbles()
    assistants = chat.assistant_bubbles()
    record(evidence, "U24 steer confirmed", users=users, assistant=assistants[-1][:300])
    assert any("STEER-24" in u for u in users), f"确认插入后时间线必须出现 STEER-24: {users}"
    assert "STEER-24" in assistants[-1], f"最终答复应体现补充意图: {assistants[-1]}"
    assert api.runtime_get(workspace_id, sid).body["opencodeSessionId"] == oc_before

    # 4) 变体（U24 step 9）：回合空闲已结束后再发 → 不出 steer 确认，直接走普通发送
    assert not chat.is_streaming()
    idle_turn = chat.send_and_wait("IDLE-AFTER-24")
    assert not chat.has_steer_confirm(), "空闲时发送不得弹出 steer 确认"
    assert "IDLE-AFTER-24" in " ".join(chat.user_bubbles())
    assert idle_turn.assistant.strip()

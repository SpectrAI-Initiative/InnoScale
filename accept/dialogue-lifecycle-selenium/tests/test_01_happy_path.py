"""快乐路径（U1 + U4 + U6 + U16 + U22）：新建（cold）→ open 不起机 → continue → 工具流式 → 复用 → 刷新 → release → rail 仍在。"""

from __future__ import annotations

import logging
import time

import pytest

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.chat_app import ChatApp
from lib.pages.probe_app import shell_outputs, stream_timing
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

log = logging.getLogger("accept.happy")

pytestmark = [pytest.mark.happy, pytest.mark.requires_auth]


def test_happy_path_cold_open_continue_refresh_release(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(1)
    before_names = rail.agent_session_names()
    rail.create_agent_session()
    names = rail.agent_session_names()
    assert len(names) == len(before_names) + 1

    # U1: 新建会话保持 cold，未 continue 前不挂聊天界面、不起沙箱
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    status = runtime.status()
    assert status == "cold"
    assert not runtime.has_chat_surface(), "cold 不得挂聊天面 (#opencode-slot / opencode-chat)"
    record(evidence, "created cold session", status=status, sessions=names)

    # A2 / U15: open / GET 保持 cold
    sessions = api.sessions(workspace_id)
    assert sessions.ok, clip(sessions.text)
    active_id = sessions.body.get("activeSessionId")
    assert active_id

    opened = api.runtime_open(workspace_id, active_id)
    assert opened.ok, clip(opened.text)
    assert opened.body.get("state") == "cold"
    assert opened.body.get("opencodeSessionId") in (None, "")
    got = api.runtime_get(workspace_id, active_id)
    assert got.ok and got.body.get("state") == "cold"
    blob = clip(opened.body) + clip(got.body)
    assert "endpoint" not in blob.lower() or "/api/opencode" in blob
    record(evidence, "open keeps cold", open=opened.body, get=got.body, ms=opened.ms)

    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    record(evidence, "continue settled", uiStatus=settled)

    if settled in {"quota_exceeded", "billing_rejected", "failed", "forbidden", "timeout"}:
        pytest.fail(f"快乐路径 continue 落到拒绝态: {settled}")

    after = api.runtime_get(workspace_id, active_id)
    assert after.ok, clip(after.text)
    assert after.body.get("state") == "ready"
    assert after.body.get("opencodeSessionId")
    assert after.body.get("gatewayBaseUrl") in ("/api/opencode", None) or str(
        after.body.get("gatewayBaseUrl", "")
    ).startswith("/api/opencode")
    opencode_session_id = after.body["opencodeSessionId"]
    record(evidence, "runtime ready", runtime=after.body, ms=after.ms)

    # U4: 对已 ready 会话重复 continue 应复用同一 opencodeSessionId
    reused = api.runtime_continue(workspace_id, active_id)
    assert reused.ok and reused.body.get("opencodeSessionId") == opencode_session_id

    leaks = runtime.assert_no_sandbox_leak_in_dom()
    assert not leaks, f"DOM 疑似泄露沙箱机密: {leaks}"

    chat = ChatApp(driver)
    surface = chat.wait_mounted(timeout=60)
    marker = f"accept-happy-{int(time.time())}"

    if surface == "probe":
        turn = chat.send_and_wait(
            f"Use your shell tool to run exactly: echo {marker} > accept-happy.txt && cat accept-happy.txt "
            "-- then describe in about 60 words what you did.",
            timeout=180,
        )
        tools = shell_outputs(api, active_id, opencode_session_id)
        timing = stream_timing(api, active_id, opencode_session_id)
        record(evidence, "streamed turn with a tool (probe)", permission=turn.permission, toolBubbles=turn.tools,
               shell=tools, sampledLengths=sorted(set(turn.lengths)), lastEnd=turn.last_end, ms=round(turn.ms),
               serverTiming=timing, reply=turn.assistant[:400])
        assert "shell" in turn.permission
        assert turn.tools and marker in turn.tools[0]
        assert any(marker in out for _, out in tools)
        assert turn.last_end == "session.execution.succeeded"
        assert turn.streamed
        assert all(t.get("firstToken") and t["firstToken"] < t.get("completed", 0) for t in timing if t.get("completed"))
        assert turn.assistant.strip()
    else:
        prompt_text = f"请使用工具检查 README.md 并验证标记 {marker}"
        turn = chat.send_and_wait(prompt_text, timeout=90)
        steps = chat.tool_steps()
        record(evidence, "streamed turn with tool (native)", surface=surface, tools=steps,
               reply=turn.assistant[:400], ms=round(turn.ms))
        assert turn.assistant.strip()
        assert steps, "native chat must render tool step(s)"
        assert prompt_text in " ".join(chat.user_bubbles())

    # U16: 刷新页面，会话仍在 rail，消息顺序不丢
    driver.refresh()
    rail.wait_ready()
    assert rail.wait_agent_sessions(1) >= 1
    listed_ids = [s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions") or []]
    assert active_id in listed_ids
    runtime.wait_present()
    refreshed = api.runtime_get(workspace_id, active_id)
    assert refreshed.ok
    if surface == "native":
        chat.wait_mounted(timeout=30)
        chat.wait_messages_loaded(at_least_user=1, timeout=15)
    record(evidence, "after refresh", runtime=refreshed.body, uiStatus=runtime.status(),
           users=chat.user_bubbles())

    # U6: 主动释放沙箱，rail 仍在，再 open 为 cold（且可见 COS 回显）
    released = api.release(active_id, force=cfg.force_release)
    record(evidence, "release", status=released.status, body=clip(released.body or released.text), ms=released.ms)
    assert released.ok, f"release failed HTTP {released.status}: {clip(released.text)}"

    rail.wait_ready()
    assert rail.wait_agent_sessions(1) >= 1
    names_after = rail.agent_session_names()
    record(evidence, "rail after release", sessions=names_after)

    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    cold_again = api.runtime_open(workspace_id, active_id)
    record(evidence, "open after release", body=cold_again.body, status=cold_again.status)
    assert cold_again.ok
    assert cold_again.body.get("state") == "cold"
    assert cold_again.body.get("opencodeSessionId") in (None, "")
    if surface == "native":
        assert runtime.has_cold_history_echo(), "释放后冷开应通过 COS 回显本轮对话"

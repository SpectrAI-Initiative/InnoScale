"""快乐路径：新建（cold）→ open 不起机 → continue → 一轮流式 → 刷新 → release → rail 仍在。"""

from __future__ import annotations

import logging
import time

import pytest

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.rail import RailPage
from lib.pages.probe_app import ProbeApp, shell_outputs, stream_timing
from lib.pages.runtime import RuntimePage
from config import AcceptConfig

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
    # New session becomes active (create API sets activeSessionId)
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    status = runtime.status()
    assert status == "cold"
    assert not runtime.has_opencode_slot(), "cold 不得挂官方 App (#opencode-slot)"
    record(evidence, "created cold session", status=status, sessions=names)

    # A2: open / GET 保持 cold；UI 进入会话即 open，不应起机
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
    # G7: 浏览器 JSON 不得夹带沙箱直连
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

    leaks = runtime.assert_no_sandbox_leak_in_dom()
    assert not leaks, f"DOM 疑似泄露沙箱机密: {leaks}"

    # 一轮流式 → 工具：在 App 输入框发 prompt，回复流式出现，shell 工具先问权限、点允许后执行。
    marker = f"accept-happy-{int(time.time())}"
    app = ProbeApp(driver)
    app.wait_mounted(timeout=60)
    turn = app.run(
        f"Use your shell tool to run exactly: echo {marker} > accept-happy.txt && cat accept-happy.txt "
        "-- then describe in about 60 words what you did.",
        timeout=180,
    )
    tools = shell_outputs(api, active_id, opencode_session_id)
    timing = stream_timing(api, active_id, opencode_session_id)
    record(evidence, "streamed turn with a tool", permission=turn.permission, toolBubbles=turn.tools, shell=tools,
           sampledLengths=sorted(set(turn.lengths)), lastEnd=turn.last_end, ms=round(turn.ms), serverTiming=timing,
           reply=turn.assistant[:400])
    assert "shell" in turn.permission, "the shell tool must ask first (App permission path)"
    assert turn.tools and marker in turn.tools[0], "the tool call shows in the App"
    assert any(marker in out for _, out in tools), f"the tool really ran in the sandbox: {tools}"
    assert turn.last_end == "session.execution.succeeded"
    assert turn.streamed, f"text must arrive in pieces, saw lengths {sorted(set(turn.lengths))}"
    assert all(t.get("firstToken") and t["firstToken"] < t.get("completed", 0) for t in timing if t.get("completed"))
    assert turn.assistant.strip()

    # 刷新：会话仍在 rail；绑定应仍可 GET
    driver.refresh()
    rail.wait_ready()
    assert rail.wait_agent_sessions(1) >= 1
    listed_ids = [s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions") or []]
    assert active_id in listed_ids
    # Re-select by staying on workspace; active should restore
    time.sleep(1)
    runtime.wait_present()
    refreshed = api.runtime_get(workspace_id, active_id)
    record(evidence, "after refresh", runtime=refreshed.body, uiStatus=runtime.status())
    assert refreshed.ok

    # release：产品无独立按钮，用同源 API（与 accept-opencode-i5 同源）
    released = api.release(active_id, force=cfg.force_release)
    record(evidence, "release", status=released.status, body=clip(released.body or released.text), ms=released.ms)
    assert released.ok, f"release failed HTTP {released.status}: {clip(released.text)}"

    # rail 仍在（删的是沙箱，不是产品会话）
    rail.wait_ready()
    assert rail.wait_agent_sessions(1) >= 1
    names_after = rail.agent_session_names()
    record(evidence, "rail after release", sessions=names_after)

    # 再 open 应为 cold（沙箱已回收）
    driver.refresh()
    rail.wait_ready()
    # select the session we released if still listed — click first matching by staying active
    cold_again = api.runtime_open(workspace_id, active_id)
    record(evidence, "open after release", body=cold_again.body, status=cold_again.status)
    assert cold_again.ok
    assert cold_again.body.get("state") == "cold"
    assert cold_again.body.get("opencodeSessionId") in (None, "")

"""配额与隔离（U2 空闲让出、U3 双 busy 429 + 切换 + 重试、U11 沙箱/会话隔离）。

对照 docs/对话生命周期验收.md §2 U2 / U3 / U11 与 §7：
- U2：两个空闲 bound 会话占满 2 坑时，continue 第三个应自动让出最久未用的空闲台（quota_yield），不返回 429；
- U3：两个 busy 会话占满 2 坑时，continue 第三个必须返回 429 `quota_exceeded`，配额卡列出可读会话名且可点击切换；
- U11：两台并排沙箱/会话互不串盘（或运行时会话隔离）。
"""

from __future__ import annotations

import logging
import time

import pytest
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.chat_app import ChatApp
from lib.pages.probe_app import shell_outputs
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

log = logging.getLogger("accept.quota")

pytestmark = [pytest.mark.quota, pytest.mark.requires_auth]


def _ensure_ready_session(runtime: RuntimePage, api: BrowserApi, workspace_id: str, timeout: float) -> str:
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
    settled = runtime.wait_ready(timeout=timeout)
    if settled == "billing_rejected":
        pytest.skip("未执行配额剧本：账户计费拒绝 continue")
    assert settled in {"ready", "app_loading", "app_error"}, f"unexpected status={settled}"
    return api.sessions(workspace_id).body["activeSessionId"]


def test_u2_idle_sessions_yield_to_third_without_429(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(3)

    # 先让 A、B 进入 ready（均为 idle bound，未在推理）
    rail.select_agent_session_by_index(0)
    sid_a = _ensure_ready_session(runtime, api, workspace_id, cfg.cold_ready_timeout_s)
    chat = ChatApp(driver)
    chat.wait_mounted()
    # 在 A 留下一句历史以便验证被让出后再恢复历史不丢
    chat.send_and_wait("请记住口令 YIELD-U2-A")

    time.sleep(0.2)
    rail.select_agent_session_by_index(1)
    sid_b = _ensure_ready_session(runtime, api, workspace_id, cfg.cold_ready_timeout_s)
    chat.wait_mounted()
    assert sid_a != sid_b

    # 再打开第 3 个对话 C 并 continue：不得 429，应自动 yield 最久未用的 A
    rail.select_agent_session_by_index(2)
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
    settled_c = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    sid_c = api.sessions(workspace_id).body["activeSessionId"]
    record(evidence, "U2 third continue", sidA=sid_a, sidB=sid_b, sidC=sid_c, uiStatus=settled_c)

    assert settled_c in {"ready", "app_loading"}, f"空闲会话应自动让出而非 429，实际: {settled_c}"
    assert not runtime.has_quota_card()

    # A 应已被让出为 cold/paused；切回 A 点 continue 应可恢复历史
    rail.select_agent_session_by_index(0)
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    if cfg.mock_mode:
        state = api.mock_state().body or {}
        yields = [e for e in state.get("auditEvents", []) if e.get("detail") == "quota_yield"]
        record(evidence, "U2 mock audit yield", yields=yields)
        assert any(y.get("sessionId") == sid_a for y in yields), f"oldest idle {sid_a} should yield: {yields}"

    runtime.click_continue()
    resumed_a = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    assert resumed_a in {"ready", "app_loading"}
    chat.wait_mounted()
    follow = chat.send_and_wait("口令是什么？")
    assert "YIELD-U2-A" in follow.assistant


def test_u3_dual_busy_blocks_third_with_quota_card_switch_and_retry(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(3)

    rail.select_agent_session_by_index(0)
    sid_a = _ensure_ready_session(runtime, api, workspace_id, cfg.cold_ready_timeout_s)
    rail.select_agent_session_by_index(1)
    sid_b = _ensure_ready_session(runtime, api, workspace_id, cfg.cold_ready_timeout_s)
    names = rail.agent_session_names()

    if cfg.mock_mode:
        # 一台用真实慢流式、一台用测试置 busy（对应 §6 测试可置 busy，模拟双 busy）
        rail.select_agent_session_by_index(0)
        chat = ChatApp(driver)
        chat.wait_mounted()
        chat.send_prompt("SLOW_STREAM 长任务占坑 A")
        chat.wait_streaming(timeout=10)
        assert api.mock_control("set_busy", sessionId=sid_b, busy=True).ok
    else:
        pytest.skip("未执行：当前 Daily 栈 Gateway 尚未自动置 busy（见 docs/对话生命周期验收.md §6），需 mock 模式或测试置 busy 辅助")

    # 打开第 3 个会话 C 并 continue → 必须 429 且配额卡可读
    rail.select_agent_session_by_index(2)
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
    settled_c = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    record(evidence, "U3 third continue when dual busy", uiStatus=settled_c)

    assert settled_c == "quota_exceeded"
    assert runtime.has_quota_card()
    assert not runtime.has_chat_surface()

    sid_c = api.sessions(workspace_id).body["activeSessionId"]
    cont = api.runtime_continue(workspace_id, sid_c)
    record(evidence, "U3 continue API 429", status=cont.status, body=clip(cont.body or cont.text))
    assert cont.status == 429
    assert (cont.body or {}).get("code") in {"quota_exceeded", "sandbox_quota_exceeded"}
    quota = (cont.body or {}).get("quota") or {}
    assert int(quota.get("limit") or 0) == 2
    active_names = [a.get("name") for a in quota.get("active") or []]
    assert names[0] in active_names and names[1] in active_names

    # 点卡片上「切换到 B」→ rail 切到 B
    switch_btns = runtime.quota_switch_buttons()
    assert len(switch_btns) >= 2
    target_btn = next((b for b in switch_btns if names[1] in b.text), switch_btns[1])
    target_btn.click()
    WebDriverWait(driver, 15).until(lambda d: rail.active_agent_session_name() == names[1])
    record(evidence, "U3 switched via quota card", active=rail.active_agent_session_name())

    # 释放 A（或清空忙态）→ 切回 C 点重试再继续 → C 成功 ready
    assert api.release(sid_a, force=True).ok
    if cfg.mock_mode:
        api.mock_control("set_busy", sessionId=sid_b, busy=False)

    rail.select_agent_session_by_index(2)
    runtime.wait_present()
    if runtime.status() == "quota_exceeded":
        runtime.click_quota_retry()
    elif runtime.status() == "cold":
        runtime.click_continue()
    final_c = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    record(evidence, "U3 C ready directly on quota retry (U57)", uiStatus=final_c)
    assert final_c in {"ready", "app_loading"}


def test_u11_sandbox_disk_and_session_isolation(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(2)
    rail.select_agent_session_by_index(0)
    sid_a = _ensure_ready_session(runtime, api, workspace_id, cfg.cold_ready_timeout_s)
    rail.select_agent_session_by_index(1)
    sid_b = _ensure_ready_session(runtime, api, workspace_id, cfg.cold_ready_timeout_s)
    assert sid_a != sid_b

    oc_a = api.runtime_get(workspace_id, sid_a).body["opencodeSessionId"]
    oc_b = api.runtime_get(workspace_id, sid_b).body["opencodeSessionId"]
    assert oc_a != oc_b

    chat = ChatApp(driver)
    if chat.wait_mounted() == "probe":
        from tests.test_20_gates import gateway

        marker = f"accept-local-{int(time.time())}"
        rail.select_agent_session_by_index(0)
        runtime.wait_present()
        chat.wait_mounted()
        chat.send_and_wait(
            f"Use your shell tool to run exactly: echo {marker} > /tmp/accept-local.txt && "
            f"echo {marker} > accept-shared.txt && cat /tmp/accept-local.txt -- then reply done."
        )
        a_out = shell_outputs(api, sid_a, oc_a)
        rail.select_agent_session_by_index(1)
        runtime.wait_present()
        chat.wait_mounted()
        chat.send_and_wait(
            "Use your shell tool to run exactly: cat /tmp/accept-local.txt 2>&1; ls /tmp; cat accept-shared.txt 2>&1 -- then reply done."
        )
        b_out = shell_outputs(api, sid_b, oc_b)
        b_sessions = gateway(api, "GET", "/api/opencode/api/session", sid_b)
        b_ids = [x.get("id") for x in (b_sessions["body"] or {}).get("data") or []]
        local_seen = marker in (b_out[-1][1].split("\n")[0] if b_out else "")
        assert a_out and marker in a_out[-1][1]
        assert b_out and "No such file" in b_out[-1][1].split("\n")[0] and not local_seen
        assert oc_a not in b_ids and oc_b in b_ids
    else:
        marker_a = f"ISOLATE-A-{int(time.time())}"
        marker_b = f"ISOLATE-B-{int(time.time())}"
        rail.select_agent_session_by_index(0)
        chat.wait_mounted()
        chat.send_and_wait(f"使用工具记录隔离标记 {marker_a}")
        rail.select_agent_session_by_index(1)
        chat.wait_mounted()
        chat.send_and_wait(f"使用工具记录隔离标记 {marker_b}")

        msg_a = api.get(f"/api/opencode/api/session/{oc_a}/message").text
        msg_b = api.get(f"/api/opencode/api/session/{oc_b}/message").text
        assert marker_a in msg_a and marker_b not in msg_a
        assert marker_b in msg_b and marker_a not in msg_b
        record(evidence, "U11 native runtime session isolation", ocA=oc_a, ocB=oc_b)

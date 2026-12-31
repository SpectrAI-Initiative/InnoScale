"""U59 AGS 快照配额耗尽：LRU 淘汰 → U54 降级恢复闭环、删会话跳过/清理快照、非平台快照占满 409 保底留存。

对照 docs/对话生命周期验收.md §2 U59 与 §8.9 / §8.10：
- 开启 Mock 快照配额（limit=2），依次启动并释放 Agent 1 / Agent 2 / Agent 3：
  Agent 3 释放前自动 LRU 淘汰最老的 Agent 1 快照（总量维持 2/2）；
- 重新打开并继续被淘汰的冷会话 Agent 1：进入 ready 并弹出 U54 yellow/orange 降级恢复提示条；
- 从侧边栏删除已释放的 Agent 2：跳过新建快照并清理其既有快照（snapshots 降至 1）；
- 账号被非平台 foreign 快照占满 2/2 时：release 返回 409 `sandbox_snapshot_quota_exceeded`，保留运行中沙箱不丢状态；
- 删除操作触发 `sandbox_snapshot_quota_exceeded` 409 时，前端弹出可读提示并保留会话不删除。
"""

from __future__ import annotations

from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

import pytest

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.snapshot_quota, pytest.mark.requires_auth]


def _select_and_ready(
    cfg: AcceptConfig,
    rail: RailPage,
    runtime: RuntimePage,
    chat: ChatApp,
    session_name: str,
) -> None:
    rail.select_agent_session_by_name(session_name)
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    assert settled in {"ready", "app_loading"}, f"{session_name} settled into {settled!r}"
    chat.wait_mounted()


def test_u59_ags_snapshot_quota_lru_purge_and_foreign_block(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    if not cfg.mock_mode:
        pytest.skip("未执行：U59 可控快照限额、LRU 淘汰与异主快照占满回归需 Mock 控制面（ACCEPT_MOCK_MODE=1）")

    chat = ChatApp(driver)
    api.release_all_sandboxes()
    rail.wait_agent_sessions(3)

    assert api.mock_control("set_snapshot_quota", enabled=True, limit=2, clear=True).ok

    try:
        # 1. Agent 1（ses_demo_1）：对话并释放 -> 占用第 1 个快照名额（1/2）
        _select_and_ready(cfg, rail, runtime, chat, "Agent 1")
        chat.send_and_wait("请记住口令 U59-LRU-PASS")
        rel1 = api.release("ses_demo_1")
        assert rel1.status == 200, rel1

        # 2. Agent 2（ses_demo_2）：继续并释放 -> 占用第 2 个快照名额（2/2）
        _select_and_ready(cfg, rail, runtime, chat, "Agent 2")
        rel2 = api.release("ses_demo_2")
        assert rel2.status == 200, rel2

        state = api.mock_state().body or {}
        assert [s.get("sessionId") for s in (state.get("snapshots") or [])] == ["ses_demo_1", "ses_demo_2"]

        # 3. Agent 3（ses_demo_3）：继续并释放 -> 主动 LRU 淘汰最老的 ses_demo_1，快照池维持 2/2
        _select_and_ready(cfg, rail, runtime, chat, "Agent 3")
        rel3 = api.release("ses_demo_3")
        assert rel3.status == 200, rel3

        state = api.mock_state().body or {}
        assert [s.get("sessionId") for s in (state.get("snapshots") or [])] == ["ses_demo_2", "ses_demo_3"]
        evicted_events = [
            e for e in (state.get("auditEvents") or [])
            if e.get("type") == "snapshot_evicted_lru" and e.get("sessionId") == "ses_demo_1"
        ]
        assert evicted_events, f"expected LRU eviction event for ses_demo_1, got {state.get('auditEvents')}"

        # 4. 回到被淘汰的冷会话 Agent 1 并点击继续：进入 ready 并弹出 U54 降级恢复提示条，且 COS 历史口令完整
        rail.select_agent_session_by_name("Agent 1")
        runtime.wait_cold(timeout=cfg.hot_timeout_s)
        WebDriverWait(driver, 15).until(lambda d: any("U59-LRU-PASS" in u for u in chat.user_bubbles()))
        runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        banner = WebDriverWait(driver, 15).until(
            EC.visibility_of_element_located((By.CSS_SELECTOR, "[data-testid='agent-degraded-banner']"))
        )
        assert "已从历史恢复对话" in banner.text.strip(), banner.text
        WebDriverWait(driver, 10).until(
            EC.element_to_be_clickable((By.CSS_SELECTOR, "[data-testid='agent-degraded-dismiss']"))
        ).click()
        WebDriverWait(driver, 10).until(
            lambda d: not d.find_elements(By.CSS_SELECTOR, "[data-testid='agent-degraded-banner']")
        )

        # 5. 从侧边栏删除冷态 Agent 2（ses_demo_2）：跳过创建新快照，并清理其既有快照（总数降至 1）
        created_s2_before = len([
            e for e in ((api.mock_state().body or {}).get("auditEvents") or [])
            if e.get("type") == "snapshot_created" and e.get("sessionId") == "ses_demo_2"
        ])
        idx_agent2 = rail.agent_session_names().index("Agent 2")
        rail.delete_agent_session_by_index(idx_agent2, confirm=True)
        WebDriverWait(driver, 15).until(lambda d: "Agent 2" not in rail.agent_session_names())

        state_after_del = api.mock_state().body or {}
        assert [s.get("sessionId") for s in (state_after_del.get("snapshots") or [])] == ["ses_demo_3"]
        assert any(
            e.get("type") == "snapshot_purged" and e.get("sessionId") == "ses_demo_2"
            for e in (state_after_del.get("auditEvents") or [])
        )
        assert len([
            e for e in (state_after_del.get("auditEvents") or [])
            if e.get("type") == "snapshot_created" and e.get("sessionId") == "ses_demo_2"
        ]) == created_s2_before

        # 6. 非平台 foreign 快照占满 2/2 限额：release ses_demo_1 返回 409 sandbox_snapshot_quota_exceeded，沙箱仍 bound 留存
        assert api.mock_control(
            "set_snapshot_quota", enabled=True, limit=2, foreignCount=2, clear=True
        ).ok
        blocked_rel = api.release("ses_demo_1")
        assert blocked_rel.status == 409, blocked_rel
        assert (blocked_rel.body or {}).get("code") == "sandbox_snapshot_quota_exceeded", blocked_rel.body

        state_blocked = api.mock_state().body or {}
        assert "ses_demo_1" in (state_blocked.get("running") or [])
        assert len(state_blocked.get("snapshots") or []) == 2
        assert all(s.get("foreign") for s in (state_blocked.get("snapshots") or []))
        sbx1 = next(
            (s for s in ((api.get("/api/sandbox/me").body or {}).get("sandboxes") or []) if s.get("sessionId") == "ses_demo_1"),
            None,
        )
        assert sbx1 and sbx1.get("status") in {"bound", "busy"}

        # 7. 删除会话触发 409 sandbox_snapshot_quota_exceeded 时，界面提示配额已满且保留会话不删除
        assert api.mock_control("set_checkpoint_fail", fail=True, code="sandbox_snapshot_quota_exceeded").ok
        idx_agent3 = rail.agent_session_names().index("Agent 3")
        before_count = rail.agent_session_count()
        rail._open_session_menu_and_click(idx_agent3, "//div[contains(@class,'p21-menu')]//button[contains(.,'删除任务')]")
        rail._handle_confirm(True)
        WebDriverWait(driver, 15).until(
            lambda d: d.find_elements(By.XPATH, "//*[contains(.,'云端快照配额已满')]")
        )
        assert rail.agent_session_count() == before_count
        assert "Agent 3" in rail.agent_session_names()

        record(
            evidence,
            "U59 snapshot quota LRU + purge + 409 block verified",
            evicted=len(evicted_events),
            foreignSnapshots=len(state_blocked.get("snapshots") or []),
            remainingSessions=rail.agent_session_names(),
        )
    finally:
        api.mock_control("set_checkpoint_fail", fail=False)
        api.mock_control("set_snapshot_quota", enabled=False, clear=True)
        api.release_all_sandboxes()

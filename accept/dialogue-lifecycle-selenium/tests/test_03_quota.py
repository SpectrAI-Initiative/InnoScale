"""双会话配额：两台活跃 → 第三台 429 且卡片可切换 → 释一再生效。"""

from __future__ import annotations

import logging
import time

import pytest
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage
from config import AcceptConfig

log = logging.getLogger("accept.quota")

pytestmark = [pytest.mark.quota, pytest.mark.requires_auth]


def _continue_until_ready_or_quota(runtime: RuntimePage, timeout: float) -> str:
    runtime.click_continue()
    return runtime.wait_ready(timeout=timeout)


def test_third_session_hits_quota_card_then_release_frees_slot(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(3)
    items = rail.agent_session_items()
    assert len(items) >= 3

    # Continue first two sessions to occupy quota (limit=2)
    hot_ids: list[str] = []
    for index in range(2):
        rail.select_agent_session_by_index(index)
        time.sleep(0.8)
        runtime.wait_present()
        status = runtime.status()
        if status == "cold":
            settled = _continue_until_ready_or_quota(runtime, cfg.cold_ready_timeout_s)
            if settled == "billing_rejected":
                pytest.skip("未执行配额剧本：账户计费拒绝 continue")
            if settled == "quota_exceeded":
                # Already full from prior runs — release then retry would be needed
                record(evidence, f"session[{index}] already quota", status=settled)
            else:
                assert settled in {"ready", "app_loading", "app_error"}, settled
        sessions = api.sessions(workspace_id)
        hot_ids.append(sessions.body["activeSessionId"])
        ready = api.runtime_get(workspace_id, hot_ids[-1])
        record(evidence, f"hot session[{index}]", id=hot_ids[-1], runtime=ready.body)

    # Third session should hit quota
    rail.select_agent_session_by_index(2)
    time.sleep(0.8)
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
        third = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    else:
        third = runtime.status()
    record(evidence, "third continue", uiStatus=third)
    assert third == "quota_exceeded" or runtime.has_quota_card()
    assert runtime.has_quota_card()
    assert not runtime.has_opencode_slot()

    sessions = api.sessions(workspace_id)
    third_id = sessions.body["activeSessionId"]
    cont = api.runtime_continue(workspace_id, third_id)
    record(evidence, "third continue API", status=cont.status, body=clip(cont.body or cont.text))
    assert cont.status == 429
    assert (cont.body or {}).get("code") in {"quota_exceeded", "sandbox_quota_exceeded"}
    quota = (cont.body or {}).get("quota") or {}
    assert int(quota.get("limit") or 0) == 2 or "active" in quota

    # Release one hot session → third can continue
    victim = hot_ids[0]
    released = api.release(victim, force=cfg.force_release)
    record(evidence, "release one", session=victim, status=released.status, body=clip(released.body or released.text))
    assert released.ok, clip(released.text)

    rail.select_agent_session_by_index(2)
    time.sleep(0.8)
    runtime.wait_present()
    if runtime.status() in {"cold", "quota_exceeded"}:
        # The quota card's 重试 only looks again (use-agent-runtime.ts retry → open): with a slot
        # free it lands on the cold card, and starting stays the user's explicit 继续 click.
        if runtime.status() == "quota_exceeded":
            buttons = driver.find_elements(By.XPATH, "//button[contains(.,'重试') or contains(.,'Retry')]")
            assert buttons, "quota card has no retry button"
            buttons[0].click()
            WebDriverWait(driver, 30).until(lambda d: runtime.status() != "quota_exceeded")
            record(evidence, "quota retry after free slot", uiStatus=runtime.status())
        if runtime.status() == "cold":
            runtime.click_continue()
        settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
        record(evidence, "third after free slot", uiStatus=settled)
        assert settled not in {"quota_exceeded"}
        assert settled in {"ready", "app_loading", "app_error"}

    # Cleanup: release remaining hot sandboxes best-effort
    for sid in hot_ids[1:] + [third_id]:
        try:
            api.release(sid, force=True)
        except Exception as exc:  # noqa: BLE001
            log.warning("cleanup release %s: %s", sid, exc)

"""换浏览器：清 localStorage 再进工作区，COS 仍是 rail 回显源。"""

from __future__ import annotations

import pytest

from conftest import record
from lib.api_client import BrowserApi
from lib.auth import ensure_logged_in
from lib.pages.rail import RailPage
from config import AcceptConfig

pytestmark = [pytest.mark.browser_switch, pytest.mark.requires_auth]


def test_clear_local_storage_rail_still_from_cos(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(1)
    before = rail.agent_session_names()
    assert before, "rail 应至少有一条会话"
    listed = api.sessions(workspace_id)
    assert listed.ok
    server_names = [s.get("name") for s in (listed.body or {}).get("sessions") or []]
    record(evidence, "before clear", rail=before, server=server_names)

    # 清 localStorage / sessionStorage，模拟「换浏览器」丢本地缓存
    driver.execute_script(
        """
        try { localStorage.clear(); } catch (e) {}
        try { sessionStorage.clear(); } catch (e) {}
        """
    )
    driver.refresh()

    # Cookie 仍在 → 仍登录；若用密码登录且 cookie 被清掉则重新登录
    me = api.me()
    if me.status != 200:
        ensure_logged_in(driver, cfg)
    else:
        driver.get(f"{cfg.base_url}/workspace/{workspace_id}")

    rail.wait_ready()
    rail.wait_agent_sessions(1)
    after = rail.agent_session_names()
    listed2 = api.sessions(workspace_id)
    assert listed2.ok
    server_names2 = [s.get("name") for s in (listed2.body or {}).get("sessions") or []]
    record(evidence, "after clear", rail=after, server=server_names2)

    assert after, "清 localStorage 后 rail 仍应从 COS 拉回会话"
    assert set(server_names2) == set(server_names) or len(server_names2) >= 1
    # 名称集合应与控制面一致（允许排序差异）
    assert set(after) == set(server_names2)

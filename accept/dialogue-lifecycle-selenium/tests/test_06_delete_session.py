"""删会话：有活沙箱时删 rail 项（至少留一条）→ 实例回收，旧 runtime 不再 ready。"""

from __future__ import annotations

import logging
import time

import pytest

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage
from config import AcceptConfig

log = logging.getLogger("accept.delete")

pytestmark = [pytest.mark.delete, pytest.mark.requires_auth]


def test_delete_live_session_releases_sandbox_and_binding(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(2)
    # Create a dedicated session to delete
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    sessions = api.sessions(workspace_id)
    assert sessions.ok
    victim_id = sessions.body["activeSessionId"]
    before_count = rail.agent_session_count()
    record(evidence, "victim created", id=victim_id, count=before_count)

    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled in {"quota_exceeded", "billing_rejected"}:
        pytest.skip(f"未执行删会话收尾：无法把 victim 起成 ready ({settled})")
    ready = api.runtime_get(workspace_id, victim_id)
    assert ready.ok and ready.body.get("state") == "ready"
    record(evidence, "victim ready", runtime=ready.body)

    # Find victim index in rail (active is usually first/cur)
    # Delete via UI menu on the current (active) item
    active_index = 0
    for i, item in enumerate(rail.agent_session_items()):
        if "cur" in (item.get_attribute("class") or ""):
            active_index = i
            break

    rail.delete_agent_session_by_index(active_index, confirm=True)
    time.sleep(1)
    after_count = rail.agent_session_count()
    record(evidence, "after UI delete", count=after_count)
    assert after_count == before_count - 1
    assert after_count >= 1, "必须至少留一条会话"

    # 旧 runtime GET：不得再是 ready（403 或 cold/无绑定）
    again = api.runtime_get(workspace_id, victim_id)
    record(evidence, "runtime GET deleted session", status=again.status, body=clip(again.body or again.text))
    if again.ok:
        assert again.body.get("state") != "ready"
        assert again.body.get("opencodeSessionId") in (None, "")
    else:
        # 控制面合同：无权/不存在用 403 + code，禁止用 404 表示无权
        assert again.status in {403, 400, 404}
        if again.status == 403:
            assert (again.body or {}).get("code")

    # 列表里没有 victim
    listed = api.sessions(workspace_id)
    assert listed.ok
    ids = [s.get("id") for s in (listed.body or {}).get("sessions") or []]
    assert victim_id not in ids
    record(evidence, "list without victim", ids=ids)

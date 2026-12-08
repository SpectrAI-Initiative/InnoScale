"""回收再续：continue → release → open 看 COS → continue 为 restored/ready/degraded。"""

from __future__ import annotations

import logging

import pytest

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage
from config import AcceptConfig

log = logging.getLogger("accept.recycle")

pytestmark = [pytest.mark.recycle, pytest.mark.requires_auth]


def test_recycle_then_continue_restores_or_degrades(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)

    sessions = api.sessions(workspace_id)
    assert sessions.ok
    session_id = sessions.body["activeSessionId"]

    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled in {"quota_exceeded", "billing_rejected"}:
        pytest.skip(f"未执行完整回收再续：continue 先被拒绝 ({settled})")

    ready = api.runtime_get(workspace_id, session_id)
    assert ready.ok and ready.body.get("state") == "ready"
    opencode_id = ready.body.get("opencodeSessionId")
    record(evidence, "hot before release", runtime=ready.body)

    if not cfg.skip_prompt and opencode_id:
        prompt = api.gateway_prompt(session_id, opencode_id, "accept-recycle: say recycle-ok")
        record(evidence, "seed turn", status=prompt.status, ms=prompt.ms)

    released = api.release(session_id, force=cfg.force_release)
    record(evidence, "release", status=released.status, body=clip(released.body or released.text))
    assert released.ok, clip(released.text)

    # L1：release 后产品会话应仍在，且尽量带 opencode 快照（空数组也算写入）
    product = api.get_session(workspace_id, session_id)
    record(evidence, "product session after release", status=product.status, body=clip(product.body or product.text))
    assert product.ok, clip(product.text)
    opencode = (product.body or {}).get("opencode") if isinstance(product.body, dict) else None
    if opencode is not None:
        assert isinstance(opencode.get("messages"), list) or "messages" not in opencode

    # 只 open：cold，能看 COS（不重新起机）
    opened = api.runtime_open(workspace_id, session_id)
    assert opened.ok
    assert opened.body.get("state") == "cold"
    record(evidence, "open after recycle", body=opened.body)

    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    runtime.click_continue()
    again = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    record(evidence, "continue after recycle", uiStatus=again)

    resumed = api.runtime_get(workspace_id, session_id)
    record(evidence, "runtime after resume", body=resumed.body, status=resumed.status)
    assert resumed.ok
    state = resumed.body.get("state")
    # restored / ready / degraded 都可；不得 500
    assert state in {"ready", "cold"} or resumed.status < 500
    # 若控制面带 runtimeStatus
    runtime_status = resumed.body.get("runtimeStatus") or resumed.body.get("progress")
    record(evidence, "runtimeStatus", value=runtime_status)
    if state == "ready":
        assert resumed.body.get("opencodeSessionId")

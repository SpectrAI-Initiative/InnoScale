"""欠费：余额 ≤0 时 continue → 402，卡片可读，且 Broker ensure 次数 = 0（没有为该会话建过沙箱）。缺专用账号记未执行。"""

from __future__ import annotations

import pytest

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage
from config import AcceptConfig

pytestmark = [pytest.mark.billing, pytest.mark.requires_auth, pytest.mark.optional_env]


def test_billing_rejected_shows_card(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.enable_billing:
        pytest.skip(
            "未执行：未设置 ACCEPT_ENABLE_BILLING=1。"
            "先用 env/setup-billing-zero.ps1 临时清零 Credit（测完必须 restore），"
            "再设 ACCEPT_ENABLE_BILLING=1；对照验收文档 §3 欠费剧本。"
        )

    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)

    sessions = api.sessions(workspace_id)
    session_id = sessions.body["activeSessionId"]

    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    record(evidence, "continue settled", uiStatus=settled)
    assert settled == "billing_rejected" or runtime.has_billing_card()
    assert runtime.has_billing_card()
    assert not runtime.has_opencode_slot()

    cont = api.runtime_continue(workspace_id, session_id)
    record(evidence, "continue API", status=cont.status, body=clip(cont.body or cont.text))
    assert cont.status == 402
    assert (cont.body or {}).get("code") == "billing_rejected"

    # A7 / §3 欠费: the gate sits before ensure. Every ensure writes a sandbox_instances
    # row for the session first (status creating), so no row means ensure never ran.
    from lib.cloud import sandbox_rows_for_session

    rows = sandbox_rows_for_session(session_id)
    mine = [b for b in (api.get("/api/sandbox/me").body or {}).get("sandboxes", []) if b.get("sessionId") == session_id]
    record(evidence, "ensure count", sandboxRows=rows, liveSandboxes=mine)
    assert rows == [], f"Broker ensure ran for a rejected session: {rows}"
    assert mine == []

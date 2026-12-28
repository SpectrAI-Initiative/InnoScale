"""回收再续（§3）：改文件 → release → 只 open 能看 COS → continue 为 restored 或 degraded。

L1 与 L2 分开验：
- L1：release 后、沙箱已回收时，只 open（cold）就能从 COS 读到这一轮对话；
- L2：再 continue 后，运行时状态从 checkpoint 恢复——同一个 OpenCode 会话的历史还在，
  改过的文件还在；Broker 记为 restored（status_detail 空）或 degraded（写明原因），不 500。
"""

from __future__ import annotations

import logging
import time

import pytest

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.probe_app import ProbeApp, shell_outputs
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
    from lib.cloud import sandbox_row

    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    session_id = api.sessions(workspace_id).body["activeSessionId"]

    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    assert settled in {"ready", "app_loading"}, settled
    ready = api.runtime_get(workspace_id, session_id).body
    oc = ready["opencodeSessionId"]

    # 改文件：App 里让 shell 工具写一个文件。
    marker = f"accept-recycle-{int(time.time())}"
    app = ProbeApp(driver)
    app.wait_mounted()
    wrote = app.run(f"Use your shell tool to run exactly: echo {marker} > accept-recycle.txt && cat accept-recycle.txt -- then reply done.")
    assert any(marker in out for _, out in shell_outputs(api, session_id, oc)), "the file must be written"
    record(evidence, "changed a file", marker=marker, lastEnd=wrote.last_end)

    [box] = [b for b in (api.get("/api/sandbox/me").body or {}).get("sandboxes", []) if b.get("sessionId") == session_id]
    released = api.release(session_id)
    record(evidence, "release", status=released.status, body=clip(released.body))
    assert released.ok and (released.body or {}).get("checkpointId"), "release must checkpoint first"

    # L1：沙箱已没了，只 open 仍是 cold，COS 里有这一轮。
    opened = api.runtime_open(workspace_id, session_id)
    product = api.get_session(workspace_id, session_id).body or {}
    stored = product.get("opencode") or (product.get("session") or {}).get("opencode") or {}
    texts = " ".join(str(m) for m in stored.get("messages") or [])
    record(evidence, "L1 open after recycle", state=opened.body.get("state"), messages=len(stored.get("messages") or []))
    assert opened.body.get("state") == "cold" and not opened.body.get("opencodeSessionId")
    assert marker in texts, "the conversation must be readable from COS without a sandbox"

    # L2：continue 后恢复。
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    runtime.click_continue()
    again = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    resumed = api.runtime_get(workspace_id, session_id).body or {}
    [box2] = [b for b in (api.get("/api/sandbox/me").body or {}).get("sandboxes", []) if b.get("sessionId") == session_id]
    row = sandbox_row(box2["sandboxId"])
    restored = row["status_detail"] is None and row["last_checkpoint_id"] == released.body["checkpointId"]
    degraded = (row["status_detail"] or "").startswith("restore_degraded")
    record(evidence, "continue after recycle", uiStatus=again, newSandbox=box2["sandboxId"], oldSandbox=box["sandboxId"],
           checkpoint=row["last_checkpoint_id"], statusDetail=row["status_detail"], restored=restored, degraded=degraded)
    assert again in {"ready", "app_loading"}, again
    assert box2["sandboxId"] != box["sandboxId"], "a new sandbox after the recycle"
    assert restored or degraded, "the continue must report restored or degraded"
    assert resumed.get("opencodeSessionId") == oc, "the same OpenCode session comes back"

    app = ProbeApp(driver)
    app.wait_mounted()
    history = app.bubbles("user")
    check = app.run("Use your shell tool to run exactly: cat accept-recycle.txt -- then reply done.")
    outputs = shell_outputs(api, session_id, oc)
    record(evidence, "after restore", historyInApp=history[:5], lastShell=outputs[-1:] if outputs else None, lastEnd=check.last_end)
    if restored:
        assert any(marker in h for h in history), "restored: the earlier turn is in the App's history"
    assert outputs and marker in outputs[-1][1], "the changed file is there after the resume"
    api.release(session_id, force=True)

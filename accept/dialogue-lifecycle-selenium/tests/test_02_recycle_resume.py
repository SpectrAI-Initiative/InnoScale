"""回收再续（U5 + U15 + U20）：写入口令/文件 → release → 只 open 看 COS 回显 → continue 恢复并直接追问。"""

from __future__ import annotations

import logging
import time

import pytest

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.chat_app import ChatApp
from lib.pages.probe_app import shell_outputs
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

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
    session_id = api.sessions(workspace_id).body["activeSessionId"]

    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    assert settled in {"ready", "app_loading"}, settled
    ready = api.runtime_get(workspace_id, session_id).body
    oc = ready["opencodeSessionId"]

    chat = ChatApp(driver)
    surface = chat.wait_mounted()
    passphrase = f"BETA-20-{int(time.time()) % 10000}"

    if surface == "probe":
        wrote = chat.send_and_wait(
            f"Use your shell tool to run exactly: echo {passphrase} > accept-recycle.txt && cat accept-recycle.txt "
            f"-- remember passphrase {passphrase}, then reply done."
        )
        assert any(passphrase in out for _, out in shell_outputs(api, session_id, oc)), "the file must be written"
        record(evidence, "changed a file & passphrase", passphrase=passphrase, lastEnd=wrote.last_end)
    else:
        wrote = chat.send_and_wait(
            f"请使用工具读取工作区并记住口令 {passphrase}，确认收到即可。"
        )
        record(evidence, "wrote passphrase turn", passphrase=passphrase, reply=wrote.assistant[:200])
        assert wrote.assistant.strip()

    sandboxes = (api.get("/api/sandbox/me").body or {}).get("sandboxes", [])
    matched = [b for b in sandboxes if b.get("sessionId") == session_id]
    assert matched, f"no sandbox record for {session_id}: {sandboxes}"
    box = matched[0]

    released = api.release(session_id, force=cfg.force_release)
    record(evidence, "release", status=released.status, body=clip(released.body))
    assert released.ok and (released.body or {}).get("checkpointId"), "release must checkpoint first"

    # U15 (L1)：沙箱已没了，刷新冷打开保持 cold、不起机，COS 与 UI 均可回显这一轮
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    opened = api.runtime_open(workspace_id, session_id)
    product = api.get_session(workspace_id, session_id).body or {}
    stored = product.get("opencode") or (product.get("session") or {}).get("opencode") or {}
    texts = " ".join(str(m) for m in stored.get("messages") or [])
    record(evidence, "L1 open after recycle", state=opened.body.get("state"), messages=len(stored.get("messages") or []))
    assert opened.body.get("state") == "cold" and not opened.body.get("opencodeSessionId")
    assert passphrase in texts, "the conversation must be readable from COS without a sandbox"
    if surface == "native":
        chat.wait_cold_echo()
        assert passphrase in " ".join(chat.user_bubbles()), "冷打开 UI 必须回显 COS 用户句"

    # U5 / U20 (L2)：continue 后恢复同一 OpenCode 会话，并能直接基于历史续问
    runtime.click_continue()
    again = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    resumed = api.runtime_get(workspace_id, session_id).body or {}
    sandboxes2 = (api.get("/api/sandbox/me").body or {}).get("sandboxes", [])
    box2 = [b for b in sandboxes2 if b.get("sessionId") == session_id][0]

    if cfg.mock_mode:
        restored = box2.get("status_detail") is None
        degraded = str(box2.get("status_detail") or "").startswith("restore_degraded")
    else:
        from lib.cloud import sandbox_row

        row = sandbox_row(box2["sandboxId"])
        restored = row["status_detail"] is None and row["last_checkpoint_id"] == released.body["checkpointId"]
        degraded = (row["status_detail"] or "").startswith("restore_degraded")

    record(evidence, "continue after recycle", uiStatus=again, newSandbox=box2["sandboxId"], oldSandbox=box["sandboxId"],
           restored=restored, degraded=degraded)
    assert again in {"ready", "app_loading"}, again
    assert box2["sandboxId"] != box["sandboxId"], "a new sandbox after the recycle"
    assert restored or degraded, "the continue must report restored or degraded"
    assert resumed.get("opencodeSessionId") == oc, "the same OpenCode session comes back"

    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=1, timeout=15)
    history = chat.user_bubbles()
    if restored:
        assert any(passphrase in h for h in history), "restored: the earlier turn is in the App's history"

    # U20: 不复述口令正文，直接追问「口令是什么？」
    follow = chat.send_and_wait("口令是什么？")
    record(evidence, "U20 followup after cold restore", reply=follow.assistant[:300])
    assert passphrase in follow.assistant, f"冷起后续问应答出 {passphrase}: {follow.assistant}"

    if surface == "probe":
        chat.send_and_wait("Use your shell tool to run exactly: cat accept-recycle.txt -- then reply done.")
        outputs = shell_outputs(api, session_id, oc)
        assert outputs and passphrase in outputs[-1][1], "the changed file is there after the resume"

    api.release(session_id, force=True)

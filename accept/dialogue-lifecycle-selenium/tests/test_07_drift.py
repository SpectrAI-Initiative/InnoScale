"""漂移：杀掉沙箱进程后再 continue；不返回死地址。缺 Docker 权限记未执行。"""

from __future__ import annotations

import logging
import subprocess

import pytest

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage
from config import AcceptConfig

log = logging.getLogger("accept.drift")

pytestmark = [pytest.mark.drift, pytest.mark.requires_auth, pytest.mark.optional_env]


def _docker_sandbox_containers() -> list[str]:
    try:
        out = subprocess.check_output(
            [
                "docker",
                "ps",
                "--filter",
                "label=innoscale.sandbox=1",
                "--format",
                "{{.ID}} {{.Names}}",
            ],
            text=True,
            timeout=20,
        )
    except (subprocess.CalledProcessError, FileNotFoundError, subprocess.TimeoutExpired) as exc:
        log.warning("docker ps failed: %s", exc)
        return []
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    return lines


def test_kill_sandbox_then_continue_does_not_return_dead_endpoint(
    driver,
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    evidence: dict,
):
    if not cfg.enable_drift:
        pytest.skip(
            "未执行：未设置 ACCEPT_ENABLE_DRIFT=1。"
            "本地 docker-up-local 已是 SANDBOX_PROVIDER=docker；"
            "continue 出沙箱后 docker ps --filter label=innoscale.sandbox=1 可见，"
            "用例会 docker rm -f 再 continue。见 env/README.md。"
        )

    containers = _docker_sandbox_containers()
    record(evidence, "containers before", containers=containers)

    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    sessions = api.sessions(workspace_id)
    session_id = sessions.body["activeSessionId"]

    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled not in {"ready", "app_loading", "app_error"}:
        pytest.skip(f"未执行漂移：continue 未 ready ({settled})")

    before = api.runtime_get(workspace_id, session_id)
    record(evidence, "before kill", runtime=before.body)
    assert before.ok and before.body.get("state") == "ready"

    containers = _docker_sandbox_containers()
    record(evidence, "containers after ready", containers=containers)
    if not containers:
        pytest.skip("未执行漂移：ready 后仍看不到 innoscale.sandbox=1 容器（可能是 remote/AGS）")

    # Kill the first sandbox container hard
    cid = containers[0].split()[0]
    subprocess.check_call(["docker", "rm", "-f", cid], timeout=60)
    record(evidence, "killed", container=cid)

    # Continue again — must not 500; may restore/degraded/new sandbox
    cont = api.runtime_continue(workspace_id, session_id)
    record(evidence, "continue after kill", status=cont.status, body=clip(cont.body or cont.text), ms=cont.ms)
    assert cont.status < 500
    assert cont.status != 500
    body = cont.body or {}
    # Must not echo a dead sandbox endpoint to the browser
    text = clip(body)
    assert "endpoint" not in text.lower() or "/api/opencode" in text

    driver.refresh()
    rail.wait_ready()
    runtime.wait_present()
    ui = runtime.status()
    record(evidence, "ui after kill+continue", status=ui)
    assert ui != "failed" or body.get("state") in {"ready", "cold"}

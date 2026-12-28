"""The scripts docs/acceptance/对话生命周期验收.md §3/§4 names, run as written against the acceptance stack
with the signed-in browser's cookie. A script that prints SKIP is a failure here: it means the
stack or the cookie was missing, which this run must not be."""

from __future__ import annotations

import os
import subprocess

import pytest

from conftest import record
from lib.api_client import clip
from lib.cloud import REPO, stack_env
from tests.test_20_gates import continue_ready, new_session, release_all

pytestmark = [pytest.mark.gates, pytest.mark.requires_auth]


def _cookie(driver) -> str:
    return "; ".join(f"{c['name']}={c['value']}" for c in driver.get_cookies())


def _run(script: str, env: dict[str, str], timeout: int = 900) -> tuple[int, str]:
    done = subprocess.run(["node", f"scripts/{script}"], cwd=REPO, env={**os.environ, **env}, capture_output=True, text=True, timeout=timeout)
    return done.returncode, done.stdout + done.stderr


@pytest.fixture
def base(driver, api, cfg):
    release_all(api)
    yield {"ACCEPT_BASE_URL": cfg.base_url, "ACCEPT_COOKIE": _cookie(driver)}
    release_all(api)


def test_3_8_accept_opencode_i5(api, workspace_id, base, evidence):
    sid = new_session(api, workspace_id, "script-i5")
    ready = continue_ready(api, workspace_id, sid)
    api.gateway_prompt(sid, ready["opencodeSessionId"], "Reply with exactly: i5-script")
    code, out = _run("accept-opencode-i5.mjs", {**base, "WORKSPACE_ID": workspace_id, "SESSION_ID": sid,
                                                "SANDBOX_CHECKPOINTS": stack_env().get("SANDBOX_CHECKPOINTS", "off")})
    record(evidence, "i5 script", exit=code, out=clip(out, 3000))
    assert "SKIP" not in out
    assert code == 0 and "PASS" in out


def test_3_9_accept_billing_opencode_smoke(base, evidence):
    code, out = _run("accept-billing-opencode-smoke.mjs", {**base, "ACCEPT_API_URL": "http://127.0.0.1:8787"})
    record(evidence, "billing smoke script", exit=code, out=clip(out, 3000))
    assert code == 0 and "FAIL" not in out


def test_4_accept_opencode_perf(api, workspace_id, base, evidence):
    sid = new_session(api, workspace_id, "script-perf")
    code, out = _run("accept-opencode-perf.mjs", {**base, "WORKSPACE_ID": workspace_id, "SESSION_ID": sid, "SAMPLE_COUNT": "5"})
    record(evidence, "perf script", exit=code, out=clip(out, 6000))
    assert "SKIP:" not in out
    assert code == 0 and "continue #" in out

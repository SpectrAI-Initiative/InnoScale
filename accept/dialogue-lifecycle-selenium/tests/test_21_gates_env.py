"""Gates that need the control plane restarted with other settings.

Run with the api restarted accordingly and ACCEPT_GATE_ENV set to the same name
(env/run-gates-env.sh does both):

  cap1        SANDBOX_MAX_INSTANCES=1            → S5
  ttl60       SANDBOX_IDLE_TTL_SEC=60            → L6, S10 (and G6 wake)
  mode-off    SANDBOX_MODE=off                   → S11
  ckpt-off    SANDBOX_CHECKPOINTS=off            → L5

Without ACCEPT_GATE_ENV these tests are skipped (未执行), never failed.
"""

from __future__ import annotations

import os
import time

import pytest

from conftest import record
from lib.api_client import clip
from tests.test_20_gates import active_for, continue_ready, gateway, my_sandboxes, new_session, release_all

pytestmark = [pytest.mark.gates, pytest.mark.requires_auth]

GATE_ENV = os.environ.get("ACCEPT_GATE_ENV", "")


def needs(name: str):
    return pytest.mark.skipif(GATE_ENV != name, reason=f"未执行：需要以 {name} 重启控制面（ACCEPT_GATE_ENV={name}）")


@pytest.fixture
def clean(api):
    release_all(api)
    yield
    release_all(api)


@needs("cap1")
def test_S5_platform_cap_is_503_and_readable(api, workspace_id, clean, evidence):
    first = new_session(api, workspace_id, "S5-a")
    continue_ready(api, workspace_id, first)
    second = new_session(api, workspace_id, "S5-b")
    refused = api.runtime_continue(workspace_id, second)
    record(evidence, "S5", refused=[refused.status, refused.body])
    assert refused.status == 503, clip(refused.text)
    assert (refused.body or {}).get("code"), "503 must carry a code the frontend can show"


@needs("ttl60")
def test_L6_S10_idle_sandbox_is_paused_frees_quota_and_wakes_the_same_one(api, workspace_id, clean, evidence):
    sid = new_session(api, workspace_id, "L6")
    ready = continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    deadline = time.monotonic() + 420  # TTL 60s + maintenance tick 60s + AGS pause
    status = box["status"]
    while time.monotonic() < deadline and status != "paused":
        time.sleep(15)
        status = next((b["status"] for b in my_sandboxes(api) if b["sandboxId"] == box["sandboxId"]), "gone")
    record(evidence, "L6", sandbox=box["sandboxId"], statusAfterIdle=status)
    assert status == "paused", f"idle sandbox should be paused, is {status}"

    # S10: paused does not hold a slot: two other sessions can run.
    a = new_session(api, workspace_id, "S10-a")
    b = new_session(api, workspace_id, "S10-b")
    continue_ready(api, workspace_id, a)
    continue_ready(api, workspace_id, b)
    # …and the paused one is not woken into a third slot while two run.
    refused = api.runtime_continue(workspace_id, sid)
    record(evidence, "S10 full", refused=[refused.status, refused.body])
    assert refused.status == 429
    api.release(a, force=True)

    # G6/S10: the next Gateway request wakes the same sandbox, no 500, no new one.
    woke = gateway(api, "GET", f"/api/opencode/api/session/{ready['opencodeSessionId']}", sid)
    deadline = time.monotonic() + 120
    while woke["status"] >= 500 and time.monotonic() < deadline:
        time.sleep(5)
        woke = gateway(api, "GET", f"/api/opencode/api/session/{ready['opencodeSessionId']}", sid)
    after = [x for x in my_sandboxes(api) if x["sessionId"] == sid and x["status"] in ("bound", "busy")]
    record(evidence, "S10 wake", wake=woke["status"], after=after)
    assert woke["status"] == 200
    assert after and after[0]["sandboxId"] == box["sandboxId"], "wake must resume the same sandbox"


@needs("mode-off")
def test_S11_mode_off_refuses_and_never_runs_on_the_app_host(api, workspace_id, evidence):
    sid = new_session(api, workspace_id, "S11")
    refused = api.runtime_continue(workspace_id, sid)
    # With SANDBOX_MODE=off the broker routes are not registered at all: 404 means no sandbox exists.
    listed = api.get("/api/sandbox/me")
    sandboxes = (listed.body or {}).get("sandboxes") or [] if listed.ok else []
    record(evidence, "S11", refused=[refused.status, refused.body], sandboxMe=listed.status, sandboxes=sandboxes)
    assert refused.status in (503, 502), clip(refused.text)
    assert listed.status in (200, 404), clip(listed.text)
    assert [b for b in sandboxes if b.get("sessionId") == sid and b.get("status") in ("creating", "bound", "busy")] == []


@needs("ckpt-off")
def test_L5_without_checkpoints_release_still_reclaims(api, workspace_id, clean, evidence):
    sid = new_session(api, workspace_id, "L5")
    continue_ready(api, workspace_id, sid)
    released = api.release(sid)
    record(evidence, "L5", release=released.body, after=active_for(api, sid))
    assert released.ok and (released.body or {}).get("checkpointId") in (None, "")
    assert active_for(api, sid) == []

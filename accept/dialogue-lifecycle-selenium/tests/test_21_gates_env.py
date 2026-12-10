"""Gates that need the control plane restarted with other settings.

Run with the api restarted accordingly and ACCEPT_GATE_ENV set to the same name
(env/run-gates-env.sh does both):

  cap1        SANDBOX_MAX_INSTANCES=1            → S5
  ttl60       SANDBOX_IDLE_TTL_SEC=60            → L6, S10 (and G6 wake)
  mode-off    SANDBOX_MODE=off                   → S11
  ckpt-off    SANDBOX_CHECKPOINTS=off            → L5
  breaker     no such AGS tool + breaker after 2 → S5 (circuit breaker)
  ctimeout    5s create budget, runtime unreachable → S5 (timed-out create frees its slot)
  l1-pages    L1_SYNC_PAGE_LIMIT=1, MAX_PAGES=3  → L3 (pages merged, truncated)
  d6-prep     no restart: binds a session        → D6 (then mode-off deletes it)
  n2-docker   SANDBOX_PROVIDER=docker, not allowed → N2 (api refuses to start)
  n2-local    SANDBOX_MODE=local_exec            → N2 (api refuses to start)

Without ACCEPT_GATE_ENV these tests are skipped (未执行), never failed.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path

import pytest

from conftest import record
from lib.api_client import clip
from lib.cloud import ags_instances_for_sandbox
from tests.test_20_gates import active_for, continue_ready, gateway, my_sandboxes, new_session, release_all

D6_PREP = Path(__file__).resolve().parents[1] / "reports" / "d6-prep.json"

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


@needs("ttl60")
def test_L6_busy_is_spared_until_four_ttls_of_silence(api, workspace_id, clean, evidence):
    """markBusy has no caller on the hot path yet (§5), so the row is set busy the way markBusy would."""
    import datetime as dt

    from lib.cloud import sandbox_row, set_sandbox_activity

    def iso(seconds_ago: float) -> str:
        t = dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=seconds_ago)
        return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"

    sid = new_session(api, workspace_id, "L6-busy")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    # A turn that started 90s ago: past the 60s idle TTL, well inside 4 x TTL.
    set_sandbox_activity(box["sandboxId"], "busy", iso(90))
    time.sleep(130)  # two maintenance passes
    spared = sandbox_row(box["sandboxId"])
    record(evidence, "L6 busy spared", status=spared["status"], lastActive=spared["last_active_at"])
    assert spared["status"] == "busy", f"a busy sandbox inside 4 x TTL must not be reclaimed (is {spared['status']})"

    # Silent for 5 x TTL: treated as idle and reclaimed.
    set_sandbox_activity(box["sandboxId"], "busy", iso(300))
    deadline = time.monotonic() + 240
    row = spared
    while time.monotonic() < deadline:
        row = sandbox_row(box["sandboxId"])
        if row["status"] not in ("busy", "bound"):
            break
        time.sleep(15)
    record(evidence, "L6 busy reclaimed", status=row["status"], reason=row.get("release_reason"), detail=row.get("status_detail"))
    assert row["status"] in ("paused", "terminated"), f"busy past 4 x TTL must be reclaimed (is {row['status']})"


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


# ------------------------------------------------------------------ S5 breaker / create timeout


@needs("breaker")
def test_S5_failing_creates_open_the_breaker_then_503_without_calling_the_provider(api, workspace_id, clean, evidence):
    tries = []
    for name in ("S5b-1", "S5b-2"):
        sid = new_session(api, workspace_id, name)
        failed = api.runtime_continue(workspace_id, sid)
        tries.append({"status": failed.status, "ms": failed.ms, "body": clip(failed.body or failed.text)})
        assert failed.status >= 500, "a create against a missing tool must fail"
    sid = new_session(api, workspace_id, "S5b-3")
    refused = api.runtime_continue(workspace_id, sid)
    record(evidence, "S5 breaker", failures=tries, refused=[refused.status, refused.body, refused.ms])
    assert refused.status == 503, clip(refused.text)
    assert (refused.body or {}).get("code") == "sandbox_circuit_open", clip(refused.body)
    # Open breaker answers without asking AGS: far faster than a failed create round trip.
    assert refused.ms < min(t["ms"] for t in tries), "an open breaker must not call the provider"
    assert [b for b in my_sandboxes(api) if b.get("status") == "creating"] == []


@needs("ctimeout")
def test_S5_timed_out_create_frees_its_creating_slot(api, workspace_id, clean, evidence):
    # The data-plane domain does not resolve, so the runtime never answers its health check
    # and every create runs out of its 5s budget after AGS has started an instance.
    attempts, timed_out = [], []
    for k in range(8):
        sid = new_session(api, workspace_id, f"S5t-{k}")
        result = api.runtime_continue(workspace_id, sid)
        attempts.append({"session": sid, "status": result.status, "ms": result.ms, "body": clip(result.body or result.text)})
        assert result.status != 429, "a timed-out create must not keep its slot"
        if result.status >= 500:
            timed_out.append(sid)
        else:
            api.release(sid, force=True)
        if len(timed_out) >= 3:
            break
    boxes = my_sandboxes(api)
    record(evidence, "S5 timeout", attempts=attempts, sandboxes=boxes)
    assert len(timed_out) >= 3, "the 5s create budget should have run out at least three times"
    assert [b for b in boxes if b.get("status") in ("creating", "bound", "busy")] == []
    # …and AGS does not keep the instances the timed-out creates started.
    dead = [b for b in boxes if b.get("sessionId") in timed_out]
    deadline = time.monotonic() + 180
    leftover = []
    while time.monotonic() < deadline:
        leftover = [
            i["InstanceId"] for b in dead for i in ags_instances_for_sandbox(b["sandboxId"])
            if i.get("Status") not in ("STOPPED", "STOPPING", "FAILED")
        ]
        if not leftover:
            break
        time.sleep(15)
    record(evidence, "S5 timeout instances", leftover=leftover)
    assert leftover == [], f"timed-out creates left AGS instances running: {leftover}"


# ------------------------------------------------------------------ L3 pagination


def _transcript(api, workspace_id, sid) -> dict:
    stored = api.get_session(workspace_id, sid)
    body = stored.body or {}
    return body.get("opencode") or (body.get("session") or {}).get("opencode") or {}


@needs("l1-pages")
def test_L3_pages_are_merged_and_a_page_cap_marks_truncated(api, workspace_id, clean, evidence):
    short = new_session(api, workspace_id, "L3-short")
    ready = continue_ready(api, workspace_id, short)
    api.gateway_prompt(short, ready["opencodeSessionId"], "Reply with exactly: L3-a")
    time.sleep(25)
    assert api.release(short).ok
    merged = _transcript(api, workspace_id, short)

    long = new_session(api, workspace_id, "L3-long")
    ready = continue_ready(api, workspace_id, long)
    for k in range(3):
        api.gateway_prompt(long, ready["opencodeSessionId"], f"Reply with exactly: L3-b{k}")
        time.sleep(20)
    assert api.release(long).ok
    capped = _transcript(api, workspace_id, long)

    record(evidence, "L3", short=len(merged.get("messages") or []), shortTruncated=merged.get("truncated"),
           long=len(capped.get("messages") or []), longTruncated=capped.get("truncated"))
    # One message a page: two or more messages can only come from merging pages.
    assert len(merged.get("messages") or []) >= 2
    # Six or more messages, three pages allowed: the first three are written and marked truncated.
    assert capped.get("truncated") is True and len(capped.get("messages") or []) == 3


# ------------------------------------------------------------------ D6 (needs a binding made before mode-off)


@needs("d6-prep")
def test_D6_prepare_a_bound_session(api, workspace_id, evidence):
    from lib.cloud import binding_count

    new_session(api, workspace_id, "D6-keep")
    sid = new_session(api, workspace_id, "D6")
    continue_ready(api, workspace_id, sid)
    api.release(sid, force=True)  # the sandbox goes; the MySQL binding stays
    bound = binding_count(sid)
    D6_PREP.write_text(json.dumps({"workspaceId": workspace_id, "sessionId": sid}), encoding="utf-8")
    record(evidence, "D6 prepared", session=sid, bindings=bound)
    assert bound == 1, "the session must have its agent_runtime_sessions row"


@needs("mode-off")
def test_D6_without_a_broker_delete_still_drops_the_binding(api, workspace_id, evidence):
    from lib.cloud import binding_count

    if not D6_PREP.exists():
        pytest.skip("未执行：先用 ACCEPT_GATE_ENV=d6-prep 建一个有绑定的会话")
    prepared = json.loads(D6_PREP.read_text(encoding="utf-8"))
    assert prepared["workspaceId"] == workspace_id
    sid = prepared["sessionId"]
    before = binding_count(sid)
    deleted = api.delete_session(workspace_id, sid)
    after = binding_count(sid)
    listed = [s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions", [])]
    record(evidence, "D6", deleted=[deleted.status, deleted.body], bindingsBefore=before, bindingsAfter=after)
    D6_PREP.unlink()
    assert before == 1, "the prepared binding must still be there"
    assert deleted.status in (200, 204), clip(deleted.text)
    assert sid not in listed
    assert after == 0, "without a broker the delete must still drop the binding"


# ------------------------------------------------------------------ N2 (the api must refuse to start)


def _api_container_state() -> tuple[str, str]:
    state = subprocess.run(["docker", "inspect", "-f", "{{.State.Status}} {{.RestartCount}}", "innoscale-api-1"],
                           capture_output=True, text=True, timeout=30).stdout.strip()
    logs = subprocess.run(["docker", "logs", "--tail", "80", "innoscale-api-1"], capture_output=True, text=True, timeout=30)
    return state, (logs.stdout + logs.stderr)


def _host_sandboxes() -> list[str]:
    out = subprocess.run(["docker", "ps", "-a", "--filter", "label=innoscale.sandbox=1", "--format", "{{.Names}}"],
                         capture_output=True, text=True, timeout=30).stdout
    return [line for line in out.splitlines() if line.strip()]


def _n2(guest_driver, cfg, evidence, expected: str):
    guest_driver.get(cfg.base_url + "/")
    guest_driver.set_script_timeout(40)
    # Status 0: no answer within 20s (the gateway is still waiting on an api that never came up).
    me = guest_driver.execute_async_script(
        "const cb = arguments[arguments.length - 1]; const ctrl = new AbortController();"
        "setTimeout(() => ctrl.abort(), 20000);"
        "fetch('/api/auth/me', {credentials: 'same-origin', signal: ctrl.signal}).then(r => cb(r.status)).catch(e => cb(0));"
    )
    state, logs = _api_container_state()
    sandboxes = _host_sandboxes()
    record(evidence, "N2", apiFromBrowser=me, container=state, refusal=[l for l in logs.splitlines() if "SANDBOX" in l][-3:], hostSandboxes=sandboxes)
    assert me in (0, 502, 503, 504), f"the api must not serve with this config (HTTP {me})"
    assert expected in logs, "the api must say why it refused"
    assert sandboxes == [], "nothing may run sandboxes on the app host"


@needs("n2-docker")
def test_N2_online_shaped_config_refuses_docker_sandboxes_on_the_app_host(guest_driver, cfg, evidence):
    _n2(guest_driver, cfg, evidence, "SANDBOX_PROVIDER=docker needs SANDBOX_DOCKER_ALLOWED=true")


@needs("n2-local")
def test_N2_local_exec_is_refused(guest_driver, cfg, evidence):
    _n2(guest_driver, cfg, evidence, "SANDBOX_MODE=local_exec is not supported")

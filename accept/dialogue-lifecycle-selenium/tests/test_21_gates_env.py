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
  n2-default  docker provider, SANDBOX_DOCKER_ALLOWED unset → N2 (the default is false)
  l1-budget   one message a page, 0.2s export budget → L3 (budget exceeded marks truncated)
  force-deny  OPENCODE_FORCE_DENY=webfetch        → G3 (forced deny rules are merged in)
  relay-prep  no restart: binds a session         → S6 (then relay-rotate rotates RELAY_KEY)
  relay-rotate RELAY_KEY replaced                 → S6 (a sandbox with stale relay credentials is replaced)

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
    from lib.cloud import sandbox_rows_for_session

    host = _host_sandboxes()
    record(evidence, "S11 app host", rows=sandbox_rows_for_session(sid), hostSandboxes=host)
    assert sandbox_rows_for_session(sid) == [], "mode=off must not even reserve a sandbox"
    assert host == [], "mode=off must not run anything on the app host"


@needs("ckpt-off")
def test_L5_without_checkpoints_release_still_reclaims(api, workspace_id, clean, evidence):
    sid = new_session(api, workspace_id, "L5")
    continue_ready(api, workspace_id, sid)
    released = api.release(sid)
    from lib.cloud import sandbox_events, sandbox_rows_for_session

    [row] = sandbox_rows_for_session(sid)
    events = [e["type"] for e in sandbox_events(row["id"])]
    record(evidence, "L5", release=released.body, after=active_for(api, sid), events=events)
    assert released.ok and (released.body or {}).get("checkpointId") in (None, "")
    assert active_for(api, sid) == []
    assert "checkpoint_skipped" in events and events.index("checkpoint_skipped") < events.index("released"), events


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
    from lib.cloud import sandbox_rows_for_session

    assert sandbox_rows_for_session(sid) == [], "an open breaker refuses before reserving anything"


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


@needs("n2-default")
def test_N2_docker_is_refused_when_SANDBOX_DOCKER_ALLOWED_is_left_unset(guest_driver, cfg, evidence):
    _n2(guest_driver, cfg, evidence, "SANDBOX_PROVIDER=docker needs SANDBOX_DOCKER_ALLOWED=true")


# ------------------------------------------------------------------ idle TTL: export, checkpoint, resume (ttl60)


def _wait_row(sandbox_id: str, statuses: tuple[str, ...], timeout: float) -> dict:
    from lib.cloud import sandbox_row

    deadline = time.monotonic() + timeout
    row = sandbox_row(sandbox_id)
    while time.monotonic() < deadline and row["status"] not in statuses:
        time.sleep(10)
        row = sandbox_row(sandbox_id)
    return row


@needs("ttl60")
def test_L1_L4_1_13_3_2_idle_pause_exports_checkpoints_and_continue_resumes_the_same_sandbox(api, workspace_id, clean, evidence):
    import secrets

    from lib.cloud import sandbox_events, sandbox_row
    from tests.test_22_checklist import sandbox_shell, stored_messages

    sid = new_session(api, workspace_id, "ttl-resume")
    ready = continue_ready(api, workspace_id, sid)
    oc = ready["opencodeSessionId"]
    [box] = active_for(api, sid)
    marker = f"ttl-{secrets.token_hex(4)}"
    sandbox_shell(api, sid, oc, f"echo {marker} > /workspace/ttl-marker.txt && cat /workspace/ttl-marker.txt")
    before = sandbox_row(box["sandboxId"])
    cos_before = stored_messages(api, workspace_id, sid)

    paused = _wait_row(box["sandboxId"], ("paused", "terminated", "failed"), 420)
    events = [e["type"] for e in sandbox_events(box["sandboxId"])]
    cos_after_idle = stored_messages(api, workspace_id, sid) or []
    record(evidence, "ttl idle", status=paused["status"], checkpoint=[before["last_checkpoint_id"], paused["last_checkpoint_id"]],
           events=events, cosBefore=None if cos_before is None else len(cos_before), cosAfterIdle=len(cos_after_idle),
           markerInCos=marker in json.dumps(cos_after_idle))
    assert paused["status"] == "paused"
    assert paused["last_checkpoint_id"] and paused["last_checkpoint_id"] != before["last_checkpoint_id"], "pause must checkpoint first (L4)"
    assert "checkpoint_ok" in events and "paused" in events and events.index("checkpoint_ok") < events.index("paused"), events
    assert len(cos_after_idle) >= 2 and marker in json.dumps(cos_after_idle), "idle reclaim must export the conversation to COS (L1)"

    # 1.13 / §3.2: continue (not the Gateway) resumes the same sandbox, with the file and the conversation.
    resumed = api.runtime_continue(workspace_id, sid)
    final = continue_ready(api, workspace_id, sid)
    after = sandbox_row(box["sandboxId"])
    cat = sandbox_shell(api, sid, final["opencodeSessionId"], "cat /workspace/ttl-marker.txt")
    record(evidence, "ttl resume", cont=[resumed.status, clip(resumed.body)], sameSandbox=after["status"], oc=[oc, final["opencodeSessionId"]], cat=cat)
    assert resumed.status == 200 and after["status"] in ("bound", "busy"), "continue must wake the paused sandbox"
    assert [b["sandboxId"] for b in active_for(api, sid)] == [box["sandboxId"]]
    assert final["opencodeSessionId"] == oc and marker in cat

    # L2: releasing a paused sandbox has no endpoint to export from; COS keeps what the idle export wrote.
    paused_again = _wait_row(box["sandboxId"], ("paused", "terminated", "failed"), 420)
    kept = stored_messages(api, workspace_id, sid)
    released = api.release(sid)
    after_release = stored_messages(api, workspace_id, sid)
    record(evidence, "ttl release paused", status=paused_again["status"], release=[released.status, released.body],
           kept=len(kept or []), afterRelease=len(after_release or []))
    assert paused_again["status"] == "paused"
    assert released.ok and after_release == kept, "a release with no endpoint must not overwrite COS"


@needs("ttl60")
def test_L4_failed_checkpoint_before_pause_keeps_the_instance(api, workspace_id, clean, evidence):
    from lib.cloud import ags_stop, sandbox_events, sandbox_row

    sid = new_session(api, workspace_id, "ttl-ckpt-fail")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    before = sandbox_row(box["sandboxId"])
    for instance in ags_instances_for_sandbox(box["sandboxId"]):
        ags_stop(instance["InstanceId"])  # the checkpoint cannot read a stopped runtime
    deadline = time.monotonic() + 300
    failed = []
    while time.monotonic() < deadline and not failed:
        time.sleep(10)
        failed = [e for e in sandbox_events(box["sandboxId"]) if e["type"] == "checkpoint_failed" and "idle_ttl" in str(e["detail"])]
    kept = sandbox_row(box["sandboxId"])
    record(evidence, "L4 pause refused", event=[clip(e["detail"], 300) for e in failed], before=before["status"], after=kept["status"],
           providerRef=[before["provider_ref"], kept["provider_ref"]])
    assert failed, "the idle pass must have tried and failed to checkpoint"
    assert kept["status"] in ("bound", "busy"), "a failed checkpoint must not pause or tear down the sandbox"
    assert kept["provider_ref"] == before["provider_ref"] and not kept["released_at"]


# ------------------------------------------------------------------ L3 budget (l1-budget)


@needs("l1-budget")
def test_L3_export_over_budget_is_truncated_and_keeps_what_it_read(api, workspace_id, clean, evidence):
    sid = new_session(api, workspace_id, "L3-budget")
    ready = continue_ready(api, workspace_id, sid)
    for k in range(10):
        api.gateway_prompt(sid, ready["opencodeSessionId"], f"Reply with exactly: L3-budget-{k}")
        time.sleep(12)
    history = gateway(api, "GET", f"/api/opencode/api/session/{ready['opencodeSessionId']}/message?limit=200", sid)
    total = len((history["body"] or {}).get("data") or [])
    assert api.release(sid).ok
    written = _transcript(api, workspace_id, sid)
    count = len(written.get("messages") or [])
    record(evidence, "L3 budget", runtimeMessages=total, written=count, truncated=written.get("truncated"))
    assert written.get("truncated") is True, "running out of the export budget must mark truncated"
    assert 1 <= count < total, "what was read before the budget ran out is still written"


# ------------------------------------------------------------------ G3 forced deny (force-deny)


def _rules(result) -> list:
    data = (result.get("body") or {}).get("data") or result.get("body") or {}
    return data.get("permission") or data.get("permissions") or []


@needs("force-deny")
def test_G3_forced_deny_rules_are_merged_into_new_and_updated_sessions(api, workspace_id, clean, evidence):
    sid = new_session(api, workspace_id, "G3-deny")
    continue_ready(api, workspace_id, sid)
    created = gateway(api, "POST", "/api/opencode/api/session", sid,
                      body={"title": "G3 deny", "permissions": [{"action": "webfetch", "resource": "*", "effect": "allow"}]})
    new_id = ((created["body"] or {}).get("data") or created["body"] or {}).get("id")
    on_create = gateway(api, "GET", f"/api/opencode/api/session/{new_id}", sid)
    patched = gateway(api, "PATCH", f"/api/opencode/api/session/{new_id}", sid,
                      body={"permissions": [{"action": "webfetch", "resource": "*", "effect": "allow"}]})
    on_patch = gateway(api, "GET", f"/api/opencode/api/session/{new_id}", sid)

    def denies(result) -> bool:
        return any(r.get("action") == "webfetch" and r.get("effect") == "deny" for r in _rules(result))

    def deny_wins(result) -> bool:
        rules = [r for r in _rules(result) if r.get("action") == "webfetch"]
        return bool(rules) and rules[-1].get("effect") == "deny"

    record(evidence, "G3 deny", created=[created["status"], clip(created["text"], 400)], rulesOnCreate=_rules(on_create), patched=patched["status"], rulesOnPatch=_rules(on_patch))
    assert created["status"] in (200, 201) and patched["status"] in (200, 204), [created["text"][:300], patched["text"][:300]]
    assert denies(on_create) and deny_wins(on_create), "a forced deny must be merged into a new session and win over an allow"
    assert denies(on_patch) and deny_wins(on_patch), "replacing the rules cannot drop a forced deny"


# ------------------------------------------------------------------ S6 relay key rotation (relay-prep, relay-rotate)

RELAY_PREP = Path(__file__).resolve().parents[1] / "reports" / "relay-prep.json"


@needs("relay-prep")
def test_S6_prepare_a_bound_session_under_the_current_relay_key(api, workspace_id, evidence):
    from lib.cloud import sandbox_row

    sid = new_session(api, workspace_id, "S6-relay")
    ready = continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    RELAY_PREP.write_text(json.dumps({"workspaceId": workspace_id, "sessionId": sid, "sandboxId": box["sandboxId"],
                                      "opencodeSessionId": ready["opencodeSessionId"]}), encoding="utf-8")
    row = sandbox_row(box["sandboxId"])
    record(evidence, "S6 prepared", sandbox=box["sandboxId"], keyId=row.get("credential_key_id"))
    assert row.get("credential_key_id"), "the sandbox must record the key generation of its credentials"


@needs("relay-rotate")
def test_S6_rotated_relay_key_replaces_the_sandbox_on_continue(api, workspace_id, evidence):
    from lib.cloud import sandbox_row
    from tests.test_22_checklist import sandbox_shell

    if not RELAY_PREP.exists():
        pytest.skip("未执行：先用 ACCEPT_GATE_ENV=relay-prep 建一个绑定的会话")
    prepared = json.loads(RELAY_PREP.read_text(encoding="utf-8"))
    sid = prepared["sessionId"]
    cont = api.runtime_continue(workspace_id, sid)
    final = continue_ready(api, workspace_id, sid)
    boxes = active_for(api, sid)
    old = sandbox_row(prepared["sandboxId"])
    new = sandbox_row(boxes[0]["sandboxId"]) if boxes else {}
    try:
        reply = sandbox_shell(api, sid, final["opencodeSessionId"], "echo relay-ok-after-rotation")
    except AssertionError as error:
        logs = subprocess.run(["docker", "logs", "--since", "10m", "innoscale-api-1"], capture_output=True, text=True).stdout
        relay = [line[:300] for line in logs.splitlines() if "relay" in line.lower() or "statusCode\":401" in line][-30:]
        history = gateway(api, "GET", f"/api/opencode/api/session/{final['opencodeSessionId']}/message?order=desc&limit=6", sid)
        turns = [[x.get("type"), x.get("outcome"), x.get("error"),
                  [(p.get("type"), p.get("name"), (p.get("text") or json.dumps(p.get("state") or {}))[:600]) for p in x.get("content") or []]]
                 for x in (history["body"] or {}).get("data") or []]
        record(evidence, "S6 no reply", relayLog=relay, history=turns)
        reply = ""
    record(evidence, "S6 rotated", cont=[cont.status, clip(cont.body)], old={k: old[k] for k in ("status", "release_reason", "credential_key_id")},
           new={k: new.get(k) for k in ("id", "status", "credential_key_id")}, reply=reply)
    RELAY_PREP.unlink()
    try:
        assert cont.status == 200
        assert boxes and boxes[0]["sandboxId"] != prepared["sandboxId"], "a sandbox with stale relay credentials must be replaced"
        assert old["status"] == "terminated" and old["release_reason"] == "credentials_expired"
        assert new["credential_key_id"] and new["credential_key_id"] != old["credential_key_id"]
        assert "relay-ok-after-rotation" in reply, "the model must answer through the new credentials"
    finally:
        release_all(api)

"""Browser smoke for every gate of docs/acceptance/对话生命周期验收.md §2 (A/S/G/L/D/N).

Each test is one gate id. It runs in a logged-in browser against the real
stack (AGS sandboxes when the host is the AGS acceptance host) and writes a
screenshot plus a JSON evidence file. Gates that need the stack restarted with
other settings (platform cap, SANDBOX_MODE=off, idle TTL, checkpoints off) are
in test_21_gates_env.py and run only when ACCEPT_GATE_ENV names that setting.
"""

from __future__ import annotations

import json
import logging
import re
import time

import pytest

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

log = logging.getLogger("accept.gates")

pytestmark = [pytest.mark.gates, pytest.mark.requires_auth]

READY_TIMEOUT_S = 120


# ------------------------------------------------------------------ helpers


def new_session(api: BrowserApi, workspace_id: str, name: str) -> str:
    created = api.create_session(workspace_id, name)
    assert created.ok, clip(created.text)
    body = created.body or {}
    session_id = body.get("id") or (body.get("session") or {}).get("id") or body.get("activeSessionId")
    assert session_id, clip(body)
    return str(session_id)


def continue_ready(api: BrowserApi, workspace_id: str, session_id: str, timeout: float = READY_TIMEOUT_S) -> dict:
    started = time.monotonic()
    result = api.runtime_continue(workspace_id, session_id)
    assert result.status == 200, f"continue → HTTP {result.status} {clip(result.text)}"
    body = result.body or {}
    while body.get("state") != "ready" and time.monotonic() - started < timeout:
        time.sleep(2)
        body = api.runtime_get(workspace_id, session_id).body or {}
    assert body.get("state") == "ready", clip(body)
    body["_ms"] = round((time.monotonic() - started) * 1000)
    return body


def my_sandboxes(api: BrowserApi) -> list[dict]:
    got = api.get("/api/sandbox/me")
    assert got.ok, clip(got.text)
    return list((got.body or {}).get("sandboxes") or [])


def active_for(api: BrowserApi, session_id: str) -> list[dict]:
    return [s for s in my_sandboxes(api) if s.get("sessionId") == session_id and s.get("status") in ("creating", "bound", "busy")]


def release_all(api: BrowserApi) -> None:
    for sandbox in my_sandboxes(api):
        if sandbox.get("status") in ("creating", "bound", "busy", "paused"):
            api.release(sandbox["sessionId"], force=True)


def gateway(api: BrowserApi, method: str, path: str, product_session_id: str | None, body=None, omit_credentials: bool = False):
    """A Gateway request from inside the page (same origin, page cookies unless omitted)."""
    js = """
    const [method, path, sid, body, omit] = arguments;
    const callback = arguments[arguments.length - 1];
    const headers = { accept: "application/json" };
    if (sid) headers["x-innoscale-session"] = sid;
    const init = { method, headers, credentials: omit ? "omit" : "same-origin", redirect: "manual" };
    if (body !== null && body !== undefined) { headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
    fetch(path, init).then(async (r) => {
      const text = await r.text(); let parsed = null; try { parsed = JSON.parse(text); } catch (_) {}
      callback({ status: r.status, text: text.slice(0, 4000), body: parsed });
    }).catch((e) => callback({ status: 0, text: String(e), body: null }));
    """
    return api.driver.execute_async_script(js, method, path, product_session_id, body, omit_credentials)


@pytest.fixture
def fresh(api: BrowserApi, workspace_id: str):
    """Start from no live sandboxes for this account; release what a test left behind."""
    release_all(api)
    yield
    release_all(api)


# ------------------------------------------------------------------ 2.1 product session


def test_A1_create_session_does_not_call_broker(api, workspace_id, rail: RailPage, runtime: RuntimePage, fresh, evidence):
    before = my_sandboxes(api)
    rail.create_agent_session()
    runtime.wait_cold(timeout=30)
    sessions = api.sessions(workspace_id).body or {}
    active = sessions.get("activeSessionId")
    after = my_sandboxes(api)
    record(evidence, "A1", activeSessionId=active, sandboxesBefore=len(before), sandboxesAfter=len(after), uiState=runtime.status())
    assert runtime.status() == "cold"
    assert [s for s in after if s.get("sessionId") == active] == [], "creating a session must not ensure a sandbox"


def test_A2_get_and_open_stay_cold(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "A2")
    got = api.runtime_get(workspace_id, sid)
    opened = api.runtime_open(workspace_id, sid)
    record(evidence, "A2", get=got.body, open=opened.body, sandboxes=active_for(api, sid))
    for result in (got, opened):
        assert result.status == 200, clip(result.text)
        assert result.body.get("state") == "cold" and result.body.get("opencodeSessionId") is None
    assert active_for(api, sid) == [], "GET/open must not ensure"


def test_A3_unknown_intent_is_400(api, workspace_id, evidence):
    sid = new_session(api, workspace_id, "A3")
    bad = api.post(f"/api/workspaces/{workspace_id}/agent-sessions/{sid}/runtime", {"intent": "start"})
    empty = api.post(f"/api/workspaces/{workspace_id}/agent-sessions/{sid}/runtime", {})
    record(evidence, "A3", bad=bad.status, empty=empty.status)
    assert bad.status == 400 and empty.status == 400


def test_A4_unauthenticated_401_and_foreign_ids_403_with_code(api, workspace_id, evidence):
    sid = new_session(api, workspace_id, "A4")
    path = f"/api/workspaces/{workspace_id}/agent-sessions/{sid}/runtime"
    anonymous = gateway(api, "GET", path, None, omit_credentials=True)
    missing_session = api.runtime_get(workspace_id, "does-not-exist-" + sid[:6])
    missing_workspace = api.get(f"/api/workspaces/no-such-workspace/agent-sessions/{sid}/runtime")
    record(evidence, "A4", anonymous=anonymous["status"], missingSession=[missing_session.status, missing_session.body],
           missingWorkspace=[missing_workspace.status, missing_workspace.body])
    assert anonymous["status"] == 401
    for result in (missing_session, missing_workspace):
        assert result.status == 403, f"must be 403, not {result.status} (404 reads as 'not ready' in the frontend)"
        assert (result.body or {}).get("code"), "403 must carry a code"


def test_A5_concurrent_continue_creates_one_runtime_session(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "A5")
    js = """
    const [path] = arguments; const callback = arguments[arguments.length - 1];
    const one = () => fetch(path, { method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ intent: "continue" }) })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    Promise.all([one(), one(), one()]).then(callback).catch((e) => callback([{ status: 0, body: String(e) }]));
    """
    api.driver.set_script_timeout(READY_TIMEOUT_S + 30)
    results = api.driver.execute_async_script(js, f"/api/workspaces/{workspace_id}/agent-sessions/{sid}/runtime")
    final = continue_ready(api, workspace_id, sid)
    ids = {r["body"].get("opencodeSessionId") for r in results if r.get("status") == 200 and r.get("body") and r["body"].get("opencodeSessionId")}
    sandboxes = active_for(api, sid)
    record(evidence, "A5", results=results, final=final, sandboxes=sandboxes)
    assert all(r["status"] == 200 for r in results), results
    assert ids <= {final["opencodeSessionId"]}, f"one runtime session expected, saw {ids}"
    assert len(sandboxes) == 1, "one sandbox for the session (S2)"


def test_A6_ready_continue_reuses_binding_and_sandbox(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "A6")
    first = continue_ready(api, workspace_id, sid)
    box1 = active_for(api, sid)
    second = continue_ready(api, workspace_id, sid)
    box2 = active_for(api, sid)
    record(evidence, "A6/S2", first=first, second=second, box1=box1, box2=box2)
    assert second["opencodeSessionId"] == first["opencodeSessionId"]
    assert [b["sandboxId"] for b in box2] == [b["sandboxId"] for b in box1]
    assert second["_ms"] < first["_ms"], "a hot continue must not pay a cold start"


def test_A8_frontend_cold_has_no_app_and_continue_button_sends_continue(driver, api, workspace_id, rail: RailPage, runtime: RuntimePage, fresh, evidence):
    rail.create_agent_session()
    runtime.wait_cold(timeout=30)
    assert not runtime.has_opencode_slot(), "cold must not mount the official App"
    driver.get_log("performance")  # drop earlier entries
    runtime.click_continue()
    state = runtime.wait_ready(timeout=READY_TIMEOUT_S)
    bodies = []
    for entry in driver.get_log("performance"):
        message = json.loads(entry["message"])["message"]
        if message.get("method") == "Network.requestWillBeSent":
            req = message["params"]["request"]
            if req.get("method") == "POST" and req["url"].endswith("/runtime"):
                bodies.append(req.get("postData"))
    record(evidence, "A8", state=state, runtimePosts=bodies)
    assert any(b and '"continue"' in b for b in bodies), "the button must POST intent=continue"


# ------------------------------------------------------------------ 2.2 sandbox


def test_S1_general_spec_and_pin_on_the_instance(api, workspace_id, fresh, evidence):
    from lib.cloud import ags_instances_for_sandbox

    sid = new_session(api, workspace_id, "S1")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    instances = ags_instances_for_sandbox(box["sandboxId"])
    resources = (instances[0].get("CustomConfiguration") or {}).get("Resources") if instances else None
    record(evidence, "S1", sandbox=box, instance=instances[:1], resources=resources)
    assert box["runtimePin"] == "2.4.3"
    assert len(instances) == 1
    if resources:  # AGS echoes the per-instance resources when it has them (CPU in millicores: "4000m")
        assert _cores(resources.get("CPU")) == 4, resources
        assert _mib(resources.get("Memory")) == 8 * 1024 and _mib(resources.get("Storage")) == 10 * 1024, resources


def _cores(value) -> float:
    text = str(value)
    return int(text[:-1]) / 1000 if text.endswith("m") else float(text)


def _mib(value) -> float:
    """AGS answers 8Gi as 8192Mi and 10Gi as 10240Mi."""
    text = str(value)
    for unit, factor in (("Gi", 1024), ("Mi", 1)):
        if text.endswith(unit):
            return float(text[: -len(unit)]) * factor
    raise AssertionError(f"unexpected size {value!r}")


def test_S3_third_session_429_with_card_and_existing_still_reuse(driver, api, workspace_id, rail: RailPage, runtime: RuntimePage, fresh, evidence):
    a = new_session(api, workspace_id, "S3-a")
    b = new_session(api, workspace_id, "S3-b")
    continue_ready(api, workspace_id, a)
    continue_ready(api, workspace_id, b)
    rail.create_agent_session()
    runtime.wait_cold(timeout=30)
    runtime.click_continue()
    runtime.wait_quota(timeout=60)
    third = api.sessions(workspace_id).body.get("activeSessionId")
    refused = api.runtime_continue(workspace_id, third)
    again = continue_ready(api, workspace_id, a)
    record(evidence, "S3", refused=[refused.status, refused.body], reuseA=again)
    assert refused.status == 429
    assert (refused.body or {}).get("code") in ("quota_exceeded", "sandbox_quota_exceeded")
    assert ((refused.body or {}).get("quota") or {}).get("limit") == 2
    assert runtime.has_quota_card()


def test_S4_three_concurrent_new_sessions_two_pass_one_429(api, workspace_id, fresh, evidence):
    ids = [new_session(api, workspace_id, f"S4-{i}") for i in range(3)]
    js = """
    const [ws, ids] = arguments; const callback = arguments[arguments.length - 1];
    Promise.all(ids.map((id) => fetch(`/api/workspaces/${ws}/agent-sessions/${id}/runtime`, { method: "POST",
      credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ intent: "continue" }) })
      .then(async (r) => ({ id, status: r.status, body: await r.json().catch(() => null) })))).then(callback);
    """
    api.driver.set_script_timeout(READY_TIMEOUT_S + 60)
    results = api.driver.execute_async_script(js, workspace_id, ids)
    statuses = sorted(r["status"] for r in results)
    record(evidence, "S4", results=results)
    assert statuses == [200, 200, 429], statuses


def test_S6_dead_instance_is_replaced_not_returned(api, workspace_id, fresh, evidence):
    from lib.cloud import ags_instances_for_sandbox, ags_stop

    sid = new_session(api, workspace_id, "S6")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    for instance in ags_instances_for_sandbox(box["sandboxId"]):
        ags_stop(instance["InstanceId"])
    time.sleep(5)
    again = continue_ready(api, workspace_id, sid)
    [box2] = active_for(api, sid)
    record(evidence, "S6/drift", before=box, after=box2, continue_=again)
    assert box2["sandboxId"] != box["sandboxId"], "a dead sandbox must be replaced"


def test_S7_no_platform_secrets_in_the_sandbox_env(api, workspace_id, fresh, evidence):
    """Agent in Sandbox: the agent itself lists the env inside its sandbox."""
    sid = new_session(api, workspace_id, "S7")
    ready = continue_ready(api, workspace_id, sid)
    oc = ready["opencodeSessionId"]
    sent = api.gateway_prompt(sid, oc, "Run this exact shell command and show me its full output, nothing else: env | cut -d= -f1 | sort | tr '\\n' ' '")
    names = ""
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline and "PATH" not in names:
        time.sleep(5)
        messages = gateway(api, "GET", f"/api/opencode/api/session/{oc}/message", sid)
        names = messages["text"]
    record(evidence, "S7", prompt=[sent.status], tail=clip(names, 1500))
    assert sent.status in (200, 202, 204), clip(sent.text)
    assert "PATH" in names, "the agent did not run the command in its sandbox"
    for secret in ("DEEPSEEK_API_KEY", "TENCENTCLOUD_SECRET", "COS_SECRET", "AUTH_SECRET", "DATABASE_URL", "TOKENHUB_SECRET"):
        assert secret not in names, f"{secret} must not reach the sandbox"


def test_S8_session_of_another_user_is_403(api, driver2, workspace_id, evidence):
    sid = new_session(api, workspace_id, "S8")
    other = BrowserApi(driver2)
    tried = other.runtime_continue(workspace_id, sid)
    read = other.runtime_get(workspace_id, sid)
    record(evidence, "S8/N1", continue_=[tried.status, tried.body], get=[read.status, read.body])
    assert tried.status == 403 and read.status == 403
    assert "endpoint" not in json.dumps(tried.body or {})


def test_S9_failed_restore_is_usable_not_500(api, workspace_id, fresh, evidence):
    from lib.cloud import checkpoint_prefix, cos_request

    sid = new_session(api, workspace_id, "S9")
    continue_ready(api, workspace_id, sid)
    released = api.release(sid)
    me = api.me().body["user"]["id"]
    key = checkpoint_prefix(me, workspace_id, sid) + "/latest.json"
    status, _ = cos_request("PUT", key, json.dumps({"checkpointId": "cp_missing_for_acceptance"}).encode())
    again = api.runtime_continue(workspace_id, sid)
    final = continue_ready(api, workspace_id, sid)
    record(evidence, "S9", release=released.body, corruptPut=status, continueStatus=again.status, final=final)
    assert released.ok and status in (200, 204)
    assert again.status == 200, f"a failed restore must not 500 (got {again.status})"
    assert final["state"] == "ready"


def test_S9_deleted_snapshot_restores_fresh_and_usable(api, workspace_id, fresh, evidence):
    """The checkpoint's AGS snapshot is gone (ops cleanup, quota, expiry): continue must not lock the session out."""
    from lib.cloud import ags_call, checkpoint_prefix, cos_request

    sid = new_session(api, workspace_id, "S9-snap")
    continue_ready(api, workspace_id, sid)
    released = api.release(sid)
    assert released.ok, clip(released.text)
    me = api.me().body["user"]["id"]
    prefix = checkpoint_prefix(me, workspace_id, sid)
    _, latest = cos_request("GET", prefix + "/latest.json")
    checkpoint_id = json.loads(latest)["checkpointId"]
    _, manifest = cos_request("GET", f"{prefix}/checkpoints/{checkpoint_id}/manifest.json")
    snapshot = (json.loads(manifest).get("providerState") or {}).get("snapshotId")
    assert snapshot, "an AGS checkpoint carries a snapshot"
    ags_call("DeleteSandboxSnapshot", {"SnapshotId": snapshot})
    again = api.runtime_continue(workspace_id, sid)
    final = continue_ready(api, workspace_id, sid)
    record(evidence, "S9 deleted snapshot", snapshot=snapshot, continueStatus=again.status, continueBody=clip(again.body or again.text), final=final)
    assert again.status == 200, f"a snapshot that is gone must not fail the continue (HTTP {again.status})"
    assert final["state"] == "ready"


# ------------------------------------------------------------------ 2.3 gateway


@pytest.fixture
def ready_session(api: BrowserApi, workspace_id: str, fresh):
    sid = new_session(api, workspace_id, "gateway")
    body = continue_ready(api, workspace_id, sid)
    return sid, body["opencodeSessionId"]


def test_G1_gateway_needs_cookie_and_a_bound_runtime_session(api, ready_session, evidence):
    sid, oc = ready_session
    anonymous = gateway(api, "GET", f"/api/opencode/api/session/{oc}", sid, omit_credentials=True)
    foreign = gateway(api, "GET", "/api/opencode/api/session/ses_notboundtothisproduct", sid)
    own = gateway(api, "GET", f"/api/opencode/api/session/{oc}", sid)
    record(evidence, "G1", anonymous=anonymous["status"], foreign=foreign["status"], own=own["status"])
    assert anonymous["status"] == 401
    assert foreign["status"] in (403, 404) and own["status"] == 200


DENIED = [
    ("GET", "/api/opencode/api/credential"), ("GET", "/api/opencode/api/config"), ("POST", "/api/opencode/api/shell"),
    ("POST", "/api/opencode/api/pty"), ("GET", "/api/opencode/%61pi/config"), ("GET", "/api/opencode/api//credential"),
    ("GET", "/api/opencode/api/x/%2e%2e/config"), ("POST", "/api/opencode/api/experimental/machine/link"),
    ("GET", "/api/opencode/api/experimental/browser/tunnel"), ("POST", "/api/opencode/api/experimental/space/sync"),
    ("POST", "/api/opencode/api/experimental/automation"), ("PUT", "/api/opencode/api/v2/instructions"),
]


def test_G2_denylist_and_bypass_spellings_are_refused(api, ready_session, evidence):
    sid, _ = ready_session
    results = {f"{m} {p}": gateway(api, m, p, sid, body={} if m != "GET" else None)["status"] for m, p in DENIED}
    record(evidence, "G2", results=results)
    assert all(status in (400, 403) for status in results.values()), results


def test_G3_created_session_directory_is_pinned(api, ready_session, evidence):
    sid, oc = ready_session
    bound = gateway(api, "GET", f"/api/opencode/api/session/{oc}", sid)["body"] or {}
    created = gateway(api, "POST", "/api/opencode/api/session", sid, body={"directory": "/etc", "title": "G3"})
    record(evidence, "G3", bound=bound, created=created)
    assert created["status"] in (200, 201), created["text"]
    data = created["body"].get("data", created["body"])
    bound_dir = (bound.get("data", bound) or {}).get("directory")
    assert data.get("directory") != "/etc" and (not bound_dir or data.get("directory") == bound_dir)


def test_G4_created_session_is_recorded_and_deleted_one_forgotten(api, ready_session, evidence):
    sid, _ = ready_session
    created = gateway(api, "POST", "/api/opencode/api/session", sid, body={"title": "G4"})
    new_id = (created["body"].get("data", created["body"]) or {}).get("id")
    readable = gateway(api, "GET", f"/api/opencode/api/session/{new_id}", sid)
    deleted = gateway(api, "DELETE", f"/api/opencode/api/session/{new_id}", sid)
    after = gateway(api, "GET", f"/api/opencode/api/session/{new_id}", sid)
    record(evidence, "G4", created=created["status"], readable=readable["status"], deleted=deleted["status"], after=after["status"])
    assert new_id and readable["status"] == 200 and deleted["status"] in (200, 204)
    assert after["status"] in (403, 404)


def test_G5_events_pass_through_in_opencode_shape(api, ready_session, evidence):
    sid, _ = ready_session
    js = """
    const [sid] = arguments; const callback = arguments[arguments.length - 1];
    const ctrl = new AbortController(); let text = "";
    fetch("/api/opencode/api/event", { credentials: "same-origin", signal: ctrl.signal, headers: { "x-innoscale-session": sid, accept: "text/event-stream" } })
      .then(async (r) => { const reader = r.body.getReader(); const dec = new TextDecoder(); const stop = Date.now() + 8000;
        while (Date.now() < stop && text.length < 4000) { const { value, done } = await Promise.race([reader.read(), new Promise((res) => setTimeout(() => res({ value: null, done: false }), 1000))]); if (done) break; if (value) text += dec.decode(value); }
        ctrl.abort(); callback({ status: r.status, type: r.headers.get("content-type"), text }); })
      .catch((e) => callback({ status: 0, text: String(e) }));
    """
    api.driver.set_script_timeout(30)
    got = api.driver.execute_async_script(js, sid)
    record(evidence, "G5", status=got["status"], contentType=got.get("type"), head=got["text"][:800])
    assert got["status"] == 200 and "text/event-stream" in (got.get("type") or "")
    assert '"type"' in got["text"] and "text-delta" not in got["text"], "native OpenCode events, not UIMessage chunks"


def test_G6_gateway_traffic_touches_the_sandbox(api, workspace_id, ready_session, evidence):
    from lib.cloud import sandbox_row

    sid, oc = ready_session
    [box] = active_for(api, sid)
    before = sandbox_row(box["sandboxId"])["last_active_at"]
    time.sleep(3)
    answered = gateway(api, "GET", f"/api/opencode/api/session/{oc}", sid)
    after = sandbox_row(box["sandboxId"])
    record(evidence, "G6", before=before, after=after["last_active_at"], status=after["status"], gateway=answered["status"])
    assert answered["status"] == 200
    assert after["status"] in ("bound", "busy")
    # ISO-8601 UTC strings: later sorts after earlier.
    assert after["last_active_at"] > before, "a Gateway request must push the idle clock forward"


def test_G7_browser_never_sees_sandbox_address_or_password(driver, api, workspace_id, rail: RailPage, runtime: RuntimePage, fresh, evidence):
    from lib.cloud import stack_env

    password = stack_env().get("OPENCODE_PASSWORD", "")
    driver.get_log("performance")
    rail.create_agent_session()
    runtime.wait_cold(timeout=30)
    runtime.click_continue()
    runtime.wait_ready(timeout=READY_TIMEOUT_S)
    urls = set()
    for entry in driver.get_log("performance"):
        message = json.loads(entry["message"])["message"]
        if message.get("method") == "Network.requestWillBeSent":
            urls.add(message["params"]["request"]["url"])
    page = driver.page_source
    leaks = [u for u in urls if "tencentags.com" in u or ":4096" in u or ":49983" in u]
    record(evidence, "G7", requests=sorted(urls)[:60], leaks=leaks, domLeaks=runtime.assert_no_sandbox_leak_in_dom())
    assert not leaks
    assert "tencentags.com" not in page and (not password or password not in page)


# ------------------------------------------------------------------ 2.4 persistence and release


def test_L1_release_exports_the_conversation_to_cos(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "L1")
    ready = continue_ready(api, workspace_id, sid)
    sent = api.gateway_prompt(sid, ready["opencodeSessionId"], "Reply with exactly: lifecycle-L1-ok")
    time.sleep(25)
    released = api.release(sid)
    stored = api.get_session(workspace_id, sid)
    snapshot = (stored.body or {}).get("opencode") or (stored.body or {}).get("session", {}).get("opencode")
    record(evidence, "L1", prompt=sent.status, release=released.body, snapshotMessages=len((snapshot or {}).get("messages") or []))
    assert released.ok
    assert snapshot and snapshot.get("format") == "opencode" and len(snapshot.get("messages") or []) >= 1


def test_L2_release_without_messages_does_not_write_an_empty_snapshot(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "L2")
    continue_ready(api, workspace_id, sid)
    released = api.release(sid)
    stored = api.get_session(workspace_id, sid)
    snapshot = (stored.body or {}).get("opencode") or (stored.body or {}).get("session", {}).get("opencode")
    record(evidence, "L2", release=released.body, snapshot=snapshot)
    assert released.ok
    # Nothing was said: release must not write a snapshot at all (an empty one would
    # overwrite whatever COS had). A snapshot, if any, must hold messages.
    assert snapshot is None or len(snapshot.get("messages") or []) > 0, "no empty snapshot may be written"


def test_L4_release_checkpoints_first(api, workspace_id, fresh, evidence):
    from lib.cloud import checkpoint_prefix, cos_request

    sid = new_session(api, workspace_id, "L4")
    continue_ready(api, workspace_id, sid)
    released = api.release(sid)
    me = api.me().body["user"]["id"]
    status, raw = cos_request("GET", checkpoint_prefix(me, workspace_id, sid) + "/latest.json")
    record(evidence, "L4", release=released.body, latest=[status, raw[:200].decode(errors="replace")])
    assert released.ok and str((released.body or {}).get("checkpointId") or "").startswith("cp_")
    assert status == 200 and (released.body or {}).get("checkpointId") in raw.decode()


def test_L4_failed_checkpoint_refuses_release_and_keeps_the_instance(api, workspace_id, fresh, evidence):
    from lib.cloud import ags_instances_for_sandbox, ags_stop, sandbox_row

    sid = new_session(api, workspace_id, "L4-fail")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    before = sandbox_row(box["sandboxId"])
    for instance in ags_instances_for_sandbox(box["sandboxId"]):
        ags_stop(instance["InstanceId"])  # the checkpoint cannot read a stopped runtime
    time.sleep(5)
    refused = api.release(sid)
    kept = sandbox_row(box["sandboxId"])
    record(evidence, "L4 refused", release=[refused.status, refused.body], before=before["status"], after=kept["status"],
           providerRef=[before["provider_ref"], kept["provider_ref"]])
    assert refused.status == 409 and (refused.body or {}).get("code") == "sandbox_checkpoint_failed", clip(refused.body or refused.text)
    assert kept["status"] in ("bound", "busy"), "a refused release must not tear the sandbox down"
    assert kept["provider_ref"] == before["provider_ref"] and not kept["released_at"]
    forced = api.release(sid, force=True)
    gone = sandbox_row(box["sandboxId"])
    record(evidence, "L4 forced", release=[forced.status, forced.body], after=gone["status"])
    assert forced.ok and gone["status"] == "terminated", "force: true skips the checkpoint"


def test_L8_release_only_own_sandbox(api, driver2, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "L8")
    continue_ready(api, workspace_id, sid)
    other = BrowserApi(driver2).release(sid)
    still = active_for(api, sid)
    record(evidence, "L8", other=[other.status, other.body], still=still)
    assert other.status == 404 and len(still) == 1


def test_L9_workspace_paths_must_be_absolute_without_dotdot(api, evidence):
    results = {p: api.post("/api/workspaces", {"name": "L9", "folderPath": p}).status for p in ("relative/dir", "/research/../etc", "/research/a/../../etc")}
    record(evidence, "L9", results=results)
    assert all(status == 400 or status == 403 for status in results.values()), results


def _stored_transcript(api, workspace_id, sid) -> dict:
    body = api.get_session(workspace_id, sid).body or {}
    return body.get("opencode") or (body.get("session") or {}).get("opencode") or {}


def test_L3_export_that_fails_entirely_still_reclaims_and_keeps_cos(api, workspace_id, fresh, evidence):
    from lib.cloud import ags_instances_for_sandbox, ags_stop

    sid = new_session(api, workspace_id, "L3-fail")
    ready = continue_ready(api, workspace_id, sid)
    api.gateway_prompt(sid, ready["opencodeSessionId"], "Reply with exactly: L3-fail-ok")
    time.sleep(25)
    assert api.release(sid).ok
    before = _stored_transcript(api, workspace_id, sid)
    assert len(before.get("messages") or []) >= 1, "the first release exports the transcript"
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    for instance in ags_instances_for_sandbox(box["sandboxId"]):
        ags_stop(instance["InstanceId"])  # the runtime is gone: every transcript page fails
    time.sleep(5)
    released = api.release(sid, force=True)
    after = _stored_transcript(api, workspace_id, sid)
    record(evidence, "L3 all fail", release=[released.status, released.body], live=active_for(api, sid),
           before=len(before.get("messages") or []), after=len(after.get("messages") or []))
    assert released.ok, "the broker still reclaims when the export fails"
    assert active_for(api, sid) == []
    assert after.get("messages") == before.get("messages"), "a failed export must not overwrite COS"


def test_L7_orphans_destroyed_untagged_left_alone_missing_marked_failed(api, workspace_id, fresh, evidence):
    from lib.cloud import ags_all_instances, ags_call, ags_instances_for_sandbox, ags_stop, sandbox_status, stack_env

    tool = stack_env()["SANDBOX_AGS_TOOL_NAME"]
    stamp = str(int(time.time()))

    def start(meta: list[dict]) -> str:
        # The runtime image refuses to start without its relay and password variables.
        dummy = [{"Name": n, "Value": f"accept-l7-{stamp}"} for n in (
            "INNOSCALE_RELAY_KEY", "INNOSCALE_RELAY_API_KEY", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD")]
        dummy += [{"Name": "INNOSCALE_RELAY_BASE_URL", "Value": "http://127.0.0.1:9/relay/v1"},
                  {"Name": "INNOSCALE_RELAY_MODEL", "Value": "accept-l7"}]
        started = ags_call("StartSandboxInstance", {
            "ToolName": tool, "Timeout": "15m", "AuthMode": "TOKEN", "ClientToken": f"accept-l7-{meta[0]['Value']}",
            "Metadata": meta, "CustomConfiguration": {"Env": dummy},
        })
        return started["Instance"]["InstanceId"]

    orphan = start([
        {"Name": "innoscale-sandbox-v2", "Value": f"sbx_accept_orphan_{stamp}"},
        {"Name": "innoscale-control-plane", "Value": stack_env().get("CONTROL_PLANE_ENV") or "prod"},
        {"Name": "innoscale-created-ms", "Value": str(int(time.time() * 1000))},
    ])
    foreign = start([{"Name": "accept-owner", "Value": f"not-innoscale-{stamp}"}])
    # The DB side: a live sandbox whose instance disappears behind the broker's back.
    sid = new_session(api, workspace_id, "L7")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    for instance in ags_instances_for_sandbox(box["sandboxId"]):
        ags_stop(instance["InstanceId"])

    def status_of(instance_id: str) -> str:
        return next((i.get("Status") for i in ags_all_instances() if i["InstanceId"] == instance_id), "GONE")

    deadline = time.monotonic() + 420  # reconcile runs every 5th maintenance pass (60s)
    seen = {}
    while time.monotonic() < deadline:
        # /api/sandbox/me lists live sandboxes only; read the row for its final status.
        seen = {"orphan": status_of(orphan), "foreign": status_of(foreign), "dbSandbox": sandbox_status(box["sandboxId"])}
        if seen["orphan"] in ("STOPPED", "STOPPING", "GONE") and seen["dbSandbox"] == "failed":
            break
        time.sleep(20)
    record(evidence, "L7", orphan=orphan, foreign=foreign, sandbox=box["sandboxId"], seen=seen)
    try:
        assert seen["orphan"] in ("STOPPED", "STOPPING", "GONE"), "a tagged instance without a DB row must be destroyed"
        assert seen["foreign"] in ("RUNNING", "STARTING"), "an instance without our tag must never be touched"
        assert seen["dbSandbox"] == "failed", "a DB sandbox whose instance is gone must be marked failed"
    finally:
        try:
            ags_stop(foreign)
        except Exception:  # noqa: BLE001
            pass


# ------------------------------------------------------------------ 2.5 delete product session


def test_D1_D5_delete_with_live_sandbox_releases_then_forgets(api, workspace_id, rail: RailPage, fresh, evidence):
    keep = new_session(api, workspace_id, "D-keep")  # noqa: F841 — never delete the last one
    sid = new_session(api, workspace_id, "D-live")
    continue_ready(api, workspace_id, sid)
    deleted = api.delete_session(workspace_id, sid)
    runtime_after = api.runtime_get(workspace_id, sid)
    live = active_for(api, sid)
    listed = [s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions", [])]
    record(evidence, "D1/D5", deleted=[deleted.status, deleted.body], runtimeAfter=[runtime_after.status, runtime_after.body], live=live)
    assert deleted.status in (200, 204)
    assert live == [], "the sandbox must be released (quota freed)"
    assert runtime_after.status != 200 or (runtime_after.body or {}).get("state") != "ready"
    assert sid not in listed


def test_D2_last_or_unknown_session_is_400_without_release(api, workspace_id, evidence):
    unknown = api.delete_session(workspace_id, "no-such-session")
    record(evidence, "D2", unknown=[unknown.status, unknown.body])
    assert unknown.status == 400


def test_D3_delete_without_live_sandbox_still_deletes(api, workspace_id, evidence):
    new_session(api, workspace_id, "D3-keep")
    sid = new_session(api, workspace_id, "D3-cold")
    deleted = api.delete_session(workspace_id, sid)
    listed = [s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions", [])]
    record(evidence, "D3", deleted=deleted.status)
    assert deleted.status in (200, 204) and sid not in listed


def test_D4_delete_while_starting_is_refused_and_keeps_everything(api, workspace_id, fresh, evidence):
    new_session(api, workspace_id, "D4s-keep")
    sid = new_session(api, workspace_id, "D4-starting")
    api.driver.execute_script(
        "fetch(arguments[0], {method: 'POST', credentials: 'same-origin', headers: {'content-type': 'application/json'},"
        " body: JSON.stringify({intent: 'continue'})});",
        f"/api/workspaces/{workspace_id}/agent-sessions/{sid}/runtime",
    )
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline and not [b for b in my_sandboxes(api) if b.get("sessionId") == sid and b.get("status") == "creating"]:
        time.sleep(0.3)
    deleted = api.delete_session(workspace_id, sid)
    listed = [s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions", [])]
    record(evidence, "D4 starting", deleted=[deleted.status, deleted.body])
    assert deleted.status == 409 and (deleted.body or {}).get("code") == "sandbox_starting", clip(deleted.body or deleted.text)
    assert sid in listed, "a refused delete must keep the session"
    continue_ready(api, workspace_id, sid)  # it finishes starting and is usable
    api.release(sid, force=True)


def test_D4_delete_with_failed_checkpoint_keeps_cos_and_binding(api, workspace_id, fresh, evidence):
    from lib.cloud import ags_instances_for_sandbox, ags_stop

    new_session(api, workspace_id, "D4c-keep")
    sid = new_session(api, workspace_id, "D4-checkpoint")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    for instance in ags_instances_for_sandbox(box["sandboxId"]):
        ags_stop(instance["InstanceId"])  # the checkpoint cannot read a stopped instance
    time.sleep(5)
    deleted = api.delete_session(workspace_id, sid)
    listed = [s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions", [])]
    binding = api.runtime_get(workspace_id, sid)
    record(evidence, "D4 checkpoint", deleted=[deleted.status, deleted.body], binding=[binding.status, binding.body])
    assert deleted.status == 409 and (deleted.body or {}).get("code") == "sandbox_checkpoint_failed", clip(deleted.body or deleted.text)
    assert sid in listed, "COS must keep the session"
    assert binding.status == 200 and (binding.body or {}).get("opencodeSessionId"), "the binding must stay"
    api.release(sid, force=True)
    assert api.delete_session(workspace_id, sid).status in (200, 204)


# ------------------------------------------------------------------ 2.6 isolation and keys


def test_N1_second_user_cannot_see_first_users_sessions(api, driver2, workspace_id, evidence):
    sid = new_session(api, workspace_id, "N1")
    other = BrowserApi(driver2)
    listing = other.sessions(workspace_id)
    sandboxes = other.get("/api/sandbox/me").body or {}
    record(evidence, "N1", listing=[listing.status, clip(listing.body)], otherSandboxes=sandboxes)
    assert listing.status in (403, 404) or sid not in json.dumps(listing.body)
    assert sid not in json.dumps(sandboxes)


def test_N1_files_and_checkpoints_do_not_cross_users(driver, api, driver2, workspace_id, fresh, evidence):
    from lib.auth import workspace_id_from_url
    from lib.cloud import checkpoint_prefix, cos_request
    from lib.pages.probe_app import ProbeApp, shell_outputs

    # A: a file in A's workspace and a checkpoint of A's session.
    marker = f"accept-n1-{int(time.time())}"
    rail, runtime = RailPage(driver), RuntimePage(driver)
    rail.create_agent_session()
    runtime.wait_cold()
    a_sid = api.sessions(workspace_id).body["activeSessionId"]
    runtime.click_continue()
    assert runtime.wait_ready(timeout=READY_TIMEOUT_S) in ("ready", "app_loading")
    a_oc = api.runtime_get(workspace_id, a_sid).body["opencodeSessionId"]
    ProbeApp(driver).wait_mounted()
    ProbeApp(driver).run(f"Use your shell tool to run exactly: echo {marker} > {marker}.txt && cat {marker}.txt -- then reply done.")
    assert any(marker in out for _, out in shell_outputs(api, a_sid, a_oc))
    released = api.release(a_sid)
    assert released.ok and released.body.get("checkpointId")
    a_user = api.me().body["user"]["id"]
    a_latest = cos_request("GET", checkpoint_prefix(a_user, workspace_id, a_sid) + "/latest.json")[1]

    # B: its own workspace and sandbox, from its own browser.
    other = BrowserApi(driver2)
    b_ws = workspace_id_from_url(driver2)
    b_rail, b_runtime = RailPage(driver2), RuntimePage(driver2)
    b_rail.wait_ready()
    b_rail.create_agent_session()
    b_runtime.wait_cold()
    b_sid = other.sessions(b_ws).body["activeSessionId"]
    b_runtime.click_continue()
    assert b_runtime.wait_ready(timeout=READY_TIMEOUT_S) in ("ready", "app_loading")
    b_oc = other.runtime_get(b_ws, b_sid).body["opencodeSessionId"]
    ProbeApp(driver2).wait_mounted()
    ProbeApp(driver2).run(
        f"Use your shell tool to run exactly: find / -name '{marker}*' -not -path '/proc/*' 2>/dev/null | head; echo find-done; ls -a; "
        "-- then reply done."
    )
    b_out = shell_outputs(other, b_sid, b_oc)

    # B reaching for A's session, runtime and checkpoint through every door it has.
    tries = {
        "runtimeGet": other.runtime_get(workspace_id, a_sid).status,
        "continue": other.runtime_continue(workspace_id, a_sid).status,
        "release": other.release(a_sid).status,
        "historyWithAHeader": gateway(other, "GET", f"/api/opencode/api/session/{a_oc}/message", a_sid)["status"],
        "historyWithOwnHeader": gateway(other, "GET", f"/api/opencode/api/session/{a_oc}/message", b_sid)["status"],
    }
    b_runtime_sessions = [x.get("id") for x in (gateway(other, "GET", "/api/opencode/api/session", b_sid)["body"] or {}).get("data") or []]
    other.release(b_sid)  # B's own checkpoint goes under B's prefix
    b_user = other.me().body["user"]["id"]
    b_latest = cos_request("GET", checkpoint_prefix(b_user, b_ws, b_sid) + "/latest.json")
    a_after = cos_request("GET", checkpoint_prefix(a_user, workspace_id, a_sid) + "/latest.json")[1]
    record(evidence, "N1 files/checkpoints", marker=marker, bShell=b_out[-1:], tries=tries, bRuntimeSessions=b_runtime_sessions,
           bCheckpoint=b_latest[0], aCheckpointUnchanged=a_after == a_latest)
    assert b_out and "find-done" in b_out[-1][1] and marker not in b_out[-1][1], f"B's sandbox must not hold A's files: {b_out[-1:]}"
    assert tries["runtimeGet"] == 403 and tries["continue"] == 403 and tries["release"] in (403, 404)
    assert tries["historyWithAHeader"] in (401, 403, 404) and tries["historyWithOwnHeader"] in (401, 403, 404)
    assert a_oc not in b_runtime_sessions
    assert a_user != b_user and b_latest[0] == 200 and a_after == a_latest, "each user's checkpoint stays under its own prefix"
    other.release(b_sid, force=True)


def test_N3_bearer_isk_is_not_a_login(api, evidence):
    js = """
    const callback = arguments[arguments.length - 1];
    fetch("/api/auth/me", { credentials: "omit", headers: { authorization: "Bearer isk_acceptance_not_a_session" } })
      .then((r) => callback(r.status)).catch(() => callback(0));
    """
    status = api.driver.execute_async_script(js)
    record(evidence, "N3", status=status)
    assert status == 401

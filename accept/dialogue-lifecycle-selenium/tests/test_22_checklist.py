"""Clauses of docs/acceptance/对话生命周期验收.md the first rounds did not cover, one test per line of
docs/acceptance/对话生命周期验收.md (ids in the test names). Normal acceptance config, real AGS."""

from __future__ import annotations

import base64
import json
import re
import secrets
import time

import pytest
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

from conftest import record
from lib.api_client import BrowserApi, clip
from lib.auth import workspace_id_from_url
from lib.cloud import (
    ags_instances_for_sandbox,
    ags_stop,
    binding_count,
    binding_row,
    db_rows,
    db_write_own,
    direct_status,
    relay_call,
    sandbox_events,
    sandbox_row,
    sandbox_exec,
    sandbox_rows_for_session,
    stack_env,
)
from lib.pages.probe_app import shell_outputs
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage
from tests.test_20_gates import READY_TIMEOUT_S, active_for, continue_ready, gateway, my_sandboxes, new_session, release_all

pytestmark = [pytest.mark.gates, pytest.mark.requires_auth]

LIVE = ("creating", "bound", "busy", "paused")


@pytest.fixture
def fresh(api: BrowserApi):
    release_all(api)
    yield
    release_all(api)


def sandbox_shell(api: BrowserApi, sid: str, oc: str, command: str, timeout: float = 240) -> str:
    """Have the agent run one shell command in its sandbox; return that command's output."""
    done = f"__done_{secrets.token_hex(4)}"
    full = f"{command}; echo {done}"
    # A page showing this session mounts the probe App, which sets shell to "ask"; nobody would answer it.
    allowed = gateway(api, "PATCH", f"/api/opencode/api/session/{oc}", sid,
                      body={"permissions": [{"action": "shell", "resource": "*", "effect": "allow"}]})
    assert allowed["status"] in (200, 204), allowed["text"][:300]
    sent = api.gateway_prompt(sid, oc, f"Run this exact shell command and show me its full output, nothing else:\n{full}")
    assert sent.status in (200, 202, 204), clip(sent.text)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        time.sleep(4)
        for cmd, out in reversed(shell_outputs(api, sid, oc, limit=40)):
            if done in cmd and done in out:
                return out.split(done)[0]
    raise AssertionError(f"the agent did not run {command!r} within {timeout}s")


def mine(api: BrowserApi) -> str:
    return api.me().body["user"]["id"]


def live_rows(session_id: str) -> list[dict]:
    return [r for r in sandbox_rows_for_session(session_id) if r["status"] in LIVE]


def stored_messages(api: BrowserApi, workspace_id: str, sid: str) -> list | None:
    body = api.get_session(workspace_id, sid).body or {}
    snapshot = body.get("opencode") or (body.get("session") or {}).get("opencode")
    return None if snapshot is None else list(snapshot.get("messages") or [])


# ------------------------------------------------------------------ §1 state flow, A1/A2 in the database


def test_1_3_1_4_A1_A2_create_get_open_never_reach_the_broker(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "A1A2-db")
    after_create = sandbox_rows_for_session(sid)
    got = api.runtime_get(workspace_id, sid)
    opened = api.runtime_open(workspace_id, sid)
    after_open = sandbox_rows_for_session(sid)
    record(evidence, "1.3/1.4", afterCreate=after_create, get=[got.status, got.body], open=[opened.status, opened.body],
           afterOpen=after_open, bindings=binding_count(sid))
    assert after_create == [] and after_open == [], "no sandbox row may exist before continue (ensure = 0)"
    assert got.body.get("state") == "cold" and opened.body.get("state") == "cold"
    assert opened.body.get("opencodeSessionId") is None and got.body.get("opencodeSessionId") is None
    assert binding_count(sid) == 0


# ------------------------------------------------------------------ S3 / S4 / 1.6


def test_S3_S4_1_6_quota_names_the_active_sessions_writes_no_binding_and_counts_per_user(api, driver2, workspace_id, fresh, evidence):
    a = new_session(api, workspace_id, "S3-a")
    b = new_session(api, workspace_id, "S3-b")
    continue_ready(api, workspace_id, a)
    continue_ready(api, workspace_id, b)
    box_a = active_for(api, a)[0]["sandboxId"]
    third = new_session(api, workspace_id, "S3-c")
    refused = api.runtime_continue(workspace_id, third)
    again = continue_ready(api, workspace_id, a)
    box_a_again = active_for(api, a)[0]["sandboxId"]
    named = {x.get("productSessionId") for x in ((refused.body or {}).get("quota") or {}).get("active") or []}

    # S4: the quota is per user. Account B still gets a sandbox while A holds two.
    api_b = BrowserApi(driver2)
    ws_b = workspace_id_from_url(driver2)
    release_all(api_b)
    sid_b = new_session(api_b, ws_b, "S4-b")
    b_continue = api_b.runtime_continue(ws_b, sid_b)
    record(evidence, "S3/S4/1.6", refused=[refused.status, refused.body], named=sorted(named), thirdRows=sandbox_rows_for_session(third),
           thirdBindings=binding_count(third), reuse=[box_a, box_a_again], otherUser=[b_continue.status, (b_continue.body or {}).get("code")])
    try:
        assert refused.status == 429
        assert named == {a, b}, "429 must name the sessions holding the slots (activeSessionIds)"
        assert sandbox_rows_for_session(third) == [] and binding_count(third) == 0, "a refused ensure writes no binding"
        assert again["state"] == "ready" and box_a_again == box_a, "continue on a session holding a slot reuses its sandbox"
        assert b_continue.status == 200, "another user's quota is independent"
    finally:
        release_all(api_b)


# ------------------------------------------------------------------ A4 cross-user


def test_A4_foreign_session_is_403_with_a_code(api, driver2, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "A4-x")
    api_b = BrowserApi(driver2)
    tries = {
        "get": api_b.runtime_get(workspace_id, sid),
        "open": api_b.runtime_open(workspace_id, sid),
        "continue": api_b.runtime_continue(workspace_id, sid),
    }
    record(evidence, "A4 cross-user", **{k: [v.status, v.body] for k, v in tries.items()})
    for name, result in tries.items():
        assert result.status == 403, f"{name}: {result.status}"
        assert (result.body or {}).get("code"), f"{name}: 403 must carry a code"
    assert sandbox_rows_for_session(sid) == []


# ------------------------------------------------------------------ S7 short-lived relay credentials


def _claims(token: str) -> dict:
    payload = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


def test_S7_sandbox_holds_only_its_own_short_lived_credentials(api, workspace_id, fresh, evidence):
    env = stack_env()
    platform = {k: env[k] for k in ("RELAY_KEY", "OPENCODE_PASSWORD", "RELAY_UPSTREAM_API_KEY", "TENCENTCLOUD_SECRET_KEY", "COS_SECRET_KEY") if env.get(k)}
    sid = new_session(api, workspace_id, "S7b")
    ready = continue_ready(api, workspace_id, sid)
    oc = ready["opencodeSessionId"]
    [box] = active_for(api, sid)
    # Read through envd, not the model: the model (rightly) declines to print credentials.
    # The runtime's own process environment is what the model's shell inherits.
    code, out = sandbox_exec(sandbox_row(box["sandboxId"])["provider_ref"],
                             'pid=$(pgrep -f "^opencode serve" | head -1); tr "\\0" "\\n" < /proc/$pid/environ; echo; env')
    assert code == 0, out[-500:]
    runtime_env = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    # The image entrypoint hands INNOSCALE_RELAY_API_KEY on as INNOSCALE_RELAY_KEY to the runtime.
    token = runtime_env.get("INNOSCALE_RELAY_KEY", "")
    password = runtime_env.get("OPENCODE_SERVER_PASSWORD", "")
    leaked = sorted(name for name, value in platform.items() if value in out)
    claims = _claims(token) if token.startswith("isr1.") else {}
    model = env.get("SANDBOX_RELAY_MODEL") or env.get("LLM_MODEL") or "deepseek-v4.1-flash"
    live_status = relay_call(token, model)
    forged_status = relay_call(token[:-4] + ("AAAA" if not token.endswith("AAAA") else "BBBB"), model)
    released = api.release(sid)
    after_status = relay_call(token, model)
    record(evidence, "S7 credentials", tokenPrefix=token[:5], claims=claims, sandboxId=box["sandboxId"], leakedPlatformKeys=leaked,
           passwordIsPlatform=password == env.get("OPENCODE_PASSWORD"), relayWhileLive=live_status, relayForged=forged_status,
           release=released.status, relayAfterRelease=after_status)
    assert token.startswith("isr1."), "the sandbox must get a relay token, not the platform key"
    assert claims.get("sid") == box["sandboxId"] and claims.get("uid") == mine(api)
    assert 0 < claims["exp"] - time.time() <= 86400 + 60, "the token must expire within the configured lifetime"
    assert leaked == [], f"platform keys visible in the sandbox env: {leaked}"
    assert password and password != env.get("OPENCODE_PASSWORD"), "the sandbox password must be its own"
    assert live_status == 200, "the token works while its sandbox is live"
    assert forged_status == 401
    assert released.ok and after_status == 401, "the token must die with its sandbox"


# ------------------------------------------------------------------ S9 degraded is recorded


def test_S9_failed_restore_is_marked_degraded(api, workspace_id, fresh, evidence):
    from lib.cloud import checkpoint_prefix, cos_request

    sid = new_session(api, workspace_id, "S9b")
    continue_ready(api, workspace_id, sid)
    assert api.release(sid).ok
    key = checkpoint_prefix(mine(api), workspace_id, sid) + "/latest.json"
    status, _ = cos_request("PUT", key, json.dumps({"checkpointId": "cp_missing_for_acceptance"}).encode())
    again = api.runtime_continue(workspace_id, sid)
    final = continue_ready(api, workspace_id, sid)
    [row] = live_rows(sid)
    record(evidence, "S9 degraded", put=status, continueStatus=again.status, final=final.get("state"), statusDetail=row["status_detail"])
    assert again.status == 200 and final["state"] == "ready"
    assert str(row["status_detail"] or "").startswith("restore_degraded"), "the new sandbox must be recorded as degraded"


# ------------------------------------------------------------------ 1.17 failed holds no slot


def test_1_17_a_failed_sandbox_holds_no_quota(api, workspace_id, fresh, evidence):
    a = new_session(api, workspace_id, "Q-failed-a")
    continue_ready(api, workspace_id, a)
    [box] = active_for(api, a)
    for instance in ags_instances_for_sandbox(box["sandboxId"]):
        ags_stop(instance["InstanceId"])
    time.sleep(5)
    replaced = continue_ready(api, workspace_id, a)  # the dead one is marked failed and replaced
    b = new_session(api, workspace_id, "Q-failed-b")
    second = api.runtime_continue(workspace_id, b)
    record(evidence, "1.17", old=sandbox_row(box["sandboxId"])["status"], replaced=replaced.get("state"), second=[second.status, second.body])
    assert sandbox_row(box["sandboxId"])["status"] == "failed"
    assert second.status == 200, "a failed sandbox must not count against the user's two slots"


# ------------------------------------------------------------------ G3 import / move, G4 child sessions


def test_G3_import_and_move_are_pinned_to_the_binding_directory(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "G3-im")
    ready = continue_ready(api, workspace_id, sid)
    bound = gateway(api, "GET", f"/api/opencode/api/session/{ready['opencodeSessionId']}", sid)["body"] or {}
    bound_dir = ((bound.get("data") or bound).get("location") or {}).get("directory") or (bound.get("data") or bound).get("directory")

    # An export of the bound session, re-imported under a new id and aimed at /etc.
    imported_id = f"ses_accept{secrets.token_hex(6)}"
    info = dict(bound.get("data") or bound)
    info.update({"id": imported_id, "title": "G3 import", "location": {"directory": "/etc"}, "permissions": []})
    imported = gateway(api, "POST", "/api/opencode/api/experimental/session/import", sid,
                       body={"info": info, "location": {"directory": "/etc"}, "messages": []})
    new_id = ((imported["body"] or {}).get("data") or imported["body"] or {}).get("id") or imported_id
    imported_now = gateway(api, "GET", f"/api/opencode/api/session/{new_id}", sid)

    created = gateway(api, "POST", "/api/opencode/api/session", sid, body={"title": "G3 move"})
    moved_id = ((created["body"] or {}).get("data") or created["body"] or {}).get("id")
    moved = gateway(api, "POST", f"/api/opencode/api/session/{moved_id}/move", sid, body={"directory": "/etc"})
    moved_now = gateway(api, "GET", f"/api/opencode/api/session/{moved_id}", sid)

    def where(result):
        data = (result.get("body") or {}).get("data") or result.get("body") or {}
        return (data.get("location") or {}).get("directory") or data.get("directory")

    record(evidence, "G3 import/move", boundDir=bound_dir, imported=[imported["status"], clip(imported["text"], 600)],
           importedDir=[imported_now["status"], where(imported_now)], moved=[moved["status"], clip(moved["text"], 600)],
           movedDir=[moved_now["status"], where(moved_now)])
    assert bound_dir
    assert imported["status"] in (200, 201), "import must be accepted (and pinned), not refused"
    assert imported_now["status"] == 200 and where(imported_now) == bound_dir, "an imported session lands in the binding directory"
    assert moved["status"] in (200, 201, 204)
    assert moved_now["status"] == 200 and where(moved_now) == bound_dir, "a move cannot take a session out of the binding directory"


def test_G4_child_sessions_are_admitted_only_in_the_binding_directory(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "G4-child")
    ready = continue_ready(api, workspace_id, sid)
    oc = ready["opencodeSessionId"]
    port = stack_env().get("SANDBOX_RUNTIME_PORT") or "4096"
    curl = (f"curl -s -u opencode:$OPENCODE_SERVER_PASSWORD -H 'content-type: application/json' "
            f"-X POST http://127.0.0.1:{port}/api/session")
    create = (
        # A subagent's child: OpenCode puts it in its parent's location, the binding directory.
        f"{curl} -H 'x-opencode-directory: /workspace' "
        f"-d '{{\"parentID\":\"{oc}\",\"title\":\"child\",\"location\":{{\"directory\":\"/workspace\"}}}}'; echo; "
        # A session the runtime holds in another location (a git repo is a location of its own).
        "mkdir -p /workspace/g4-elsewhere && (cd /workspace/g4-elsewhere && git init -q); "
        f"{curl} -H 'x-opencode-directory: /workspace/g4-elsewhere' "
        "-d '{\"title\":\"elsewhere\",\"location\":{\"directory\":\"/workspace/g4-elsewhere\"}}'; echo"
    )
    [box] = active_for(api, sid)
    code, out = sandbox_exec(sandbox_row(box["sandboxId"])["provider_ref"],
                             'pid=$(pgrep -f "^opencode serve" | head -1); OPENCODE_SERVER_PASSWORD=$(tr "\\0" "\\n" < /proc/$pid/environ | sed -n "s/^OPENCODE_SERVER_PASSWORD=//p"); ' + create)
    ids = re.findall(r'"id"\s*:\s*"(ses_[A-Za-z0-9]+)"', out)
    record(evidence, "G4 child raw", out=clip(out, 1200), ids=ids)
    assert len(ids) >= 2, "the runtime did not create the two child sessions"
    inside, outside = ids[0], ids[1]
    got_inside = gateway(api, "GET", f"/api/opencode/api/session/{inside}", sid)
    got_outside = gateway(api, "GET", f"/api/opencode/api/session/{outside}", sid)
    binding = binding_row(sid)
    recorded = json.loads(binding["opencode_session_ids"])
    record(evidence, "G4 child", inside=got_inside["status"], outside=got_outside["status"], recorded=recorded)
    assert got_inside["status"] == 200, "a child in the binding directory is admitted"
    assert got_outside["status"] in (403, 404), "a session elsewhere is not"
    assert inside in recorded and outside not in recorded


# ------------------------------------------------------------------ G7 AGS access headers are the control plane's


def test_G7_sandbox_endpoint_needs_headers_the_browser_never_has(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "G7b")
    ready = continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    endpoint = sandbox_row(box["sandboxId"])["endpoint"]
    direct = direct_status(endpoint.rstrip("/") + f"/api/session/{ready['opencodeSessionId']}")
    via_gateway = gateway(api, "GET", f"/api/opencode/api/session/{ready['opencodeSessionId']}", sid)
    storage = api.driver.execute_script("return JSON.stringify([localStorage, sessionStorage, document.cookie]);")
    record(evidence, "G7 headers", direct=direct, gateway=via_gateway["status"], endpointInStorage=endpoint in storage)
    assert direct in (0, 401, 403), "the sandbox must refuse a request without the control plane's access headers"
    assert via_gateway["status"] == 200 and endpoint not in storage


# ------------------------------------------------------------------ L2 no binding / no OpenCode session: no overwrite


def test_L2_without_binding_or_opencode_session_release_keeps_cos(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "L2-nobind")
    ready = continue_ready(api, workspace_id, sid)
    api.gateway_prompt(sid, ready["opencodeSessionId"], "Reply with exactly: lifecycle-L2-kept")
    time.sleep(25)
    assert api.release(sid).ok
    kept = stored_messages(api, workspace_id, sid)
    assert kept, "the first release must have exported something"

    # No OpenCode session id on the binding.
    continue_ready(api, workspace_id, sid)
    db_write_own("UPDATE agent_runtime_sessions SET opencode_session_id = NULL, opencode_session_ids = '[]' WHERE product_session_id = %s", (sid,))
    assert api.release(sid).ok
    after_no_oc = stored_messages(api, workspace_id, sid)

    # No binding at all.
    continue_ready(api, workspace_id, sid)
    db_write_own("DELETE FROM agent_runtime_sessions WHERE product_session_id = %s", (sid,))
    assert api.release(sid).ok
    after_no_binding = stored_messages(api, workspace_id, sid)
    record(evidence, "L2 b/c", kept=len(kept), afterNoOpencodeSession=len(after_no_oc or []), afterNoBinding=len(after_no_binding or []))
    assert after_no_oc == kept, "release without an OpenCode session id must not overwrite COS"
    assert after_no_binding == kept, "release without a binding must not overwrite COS"


# ------------------------------------------------------------------ D1 reason, D3/D5 binding, §3.6 instance and quota


def test_D1_D5_3_6_delete_releases_as_session_closed_frees_quota_and_drops_the_binding(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "D-del")
    continue_ready(api, workspace_id, sid)
    [box] = active_for(api, sid)
    other = new_session(api, workspace_id, "D-other")
    continue_ready(api, workspace_id, other)
    before_bind = binding_count(sid)
    deleted = api.delete_session(workspace_id, sid)
    row = sandbox_row(box["sandboxId"])
    instances = [i.get("Status") for i in ags_instances_for_sandbox(box["sandboxId"])]
    third = new_session(api, workspace_id, "D-third")
    freed = api.runtime_continue(workspace_id, third)
    record(evidence, "D1/D5/3.6", deleted=deleted.status, row={k: row[k] for k in ("status", "release_reason", "released_at")},
           bindingBefore=before_bind, bindingAfter=binding_count(sid), instances=instances, thirdContinue=freed.status)
    assert deleted.status in (200, 204)
    assert row["status"] == "terminated" and row["release_reason"] == "session_closed" and row["released_at"]
    assert before_bind == 1 and binding_count(sid) == 0
    assert all(s in ("STOPPED", "STOPPING", None) for s in instances)
    assert freed.status == 200, "the deleted session's slot must be free"


def test_D3_delete_without_live_sandbox_drops_the_binding(api, workspace_id, fresh, evidence):
    sid = new_session(api, workspace_id, "D3-bind")
    continue_ready(api, workspace_id, sid)
    assert api.release(sid).ok
    before = binding_count(sid)
    deleted = api.delete_session(workspace_id, sid)
    record(evidence, "D3 binding", deleted=deleted.status, before=before, after=binding_count(sid))
    assert deleted.status in (200, 204) and before == 1 and binding_count(sid) == 0


def test_D2_last_session_and_malformed_ids_are_400_without_release(driver2, evidence):
    """Account B's workspace is brought down to one session (all of them are acceptance sessions)."""
    api_b = BrowserApi(driver2)
    ws_b = workspace_id_from_url(driver2)
    release_all(api_b)
    ids = [s.get("id") for s in (api_b.sessions(ws_b).body or {}).get("sessions") or [] if s.get("id")]
    for extra in ids[1:]:
        api_b.delete_session(ws_b, extra)
    remaining = [s.get("id") for s in (api_b.sessions(ws_b).body or {}).get("sessions") or []]
    assert len(remaining) == 1, f"could not bring the workspace to one session: {len(remaining)}"
    last = remaining[0]
    continue_ready(api_b, ws_b, last)
    [box] = active_for(api_b, last)
    refused_last = api_b.delete_session(ws_b, last)
    malformed = {bad: api_b.delete_session(ws_b, bad).status for bad in ("bad id!", "..%2f..%2fx", "%00")}
    still = sandbox_row(box["sandboxId"])
    record(evidence, "D2", last=[refused_last.status, refused_last.body], malformed=malformed, sandbox=still["status"])
    try:
        assert refused_last.status == 400, "the last session cannot be deleted"
        assert still["status"] in ("bound", "busy") and not still["released_at"], "a refused delete must not release"
        assert all(status == 400 for status in malformed.values()), malformed
    finally:
        release_all(api_b)


# ------------------------------------------------------------------ §3.3 the 429 card switches to a running session


def test_3_3_quota_card_switches_to_a_running_session(driver, api, workspace_id, rail: RailPage, runtime: RuntimePage, fresh, evidence):
    a = new_session(api, workspace_id, "card-a")
    b = new_session(api, workspace_id, "card-b")
    oc = {"card-a": continue_ready(api, workspace_id, a)["opencodeSessionId"],
          "card-b": continue_ready(api, workspace_id, b)["opencodeSessionId"]}
    driver.refresh()
    rail.wait_ready()
    rail.create_agent_session()
    runtime.wait_cold(timeout=30)
    runtime.click_continue()
    runtime.wait_quota(timeout=60)
    buttons = driver.find_elements(By.XPATH, "//button[starts-with(normalize-space(.),'切换到')]")
    labels = [x.text for x in buttons]
    assert len(buttons) == 2, f"the card must offer the two running sessions: {labels}"
    target = buttons[1].text.replace("切换到", "").strip()
    buttons[1].click()
    # The switch is a client-side selection: the page shows that session and mounts its App.
    assert sorted(x.replace("切换到", "").strip() for x in labels) == ["card-a", "card-b"], f"the card must name the sessions, not show ids: {labels}"
    # The page now shows that session: its App is mounted on that session's OpenCode session.
    WebDriverWait(driver, 60).until(lambda d: oc[target] in d.page_source)
    settled = runtime.wait_ready(timeout=READY_TIMEOUT_S)
    record(evidence, "3.3 switch", labels=labels, target=target, mounted=oc[target], ui=settled)
    assert settled in ("ready", "app_loading")


# ------------------------------------------------------------------ §3.5 sign out and in again


def test_3_5_after_signing_in_again_the_synced_conversation_opens_from_cos(driver, api, cfg, workspace_id, fresh, evidence):
    from lib.auth import ensure_logged_in

    sid = new_session(api, workspace_id, "relogin")
    ready = continue_ready(api, workspace_id, sid)
    marker = f"relogin-{secrets.token_hex(3)}"
    api.gateway_prompt(sid, ready["opencodeSessionId"], f"Reply with exactly: {marker}")
    time.sleep(25)
    assert api.release(sid).ok
    names_before = sorted(s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions") or [])

    # Every cookie of the browser, the identity provider's SSO session included: a real sign-in follows.
    driver.execute_cdp_cmd("Network.clearBrowserCookies", {})
    driver.execute_script("localStorage.clear(); sessionStorage.clear();")
    driver.get(cfg.base_url.rstrip("/") + "/")
    signed_out = api.me().status
    ensure_logged_in(driver, cfg)
    names_after = sorted(s.get("id") for s in (api.sessions(workspace_id).body or {}).get("sessions") or [])
    opened = api.runtime_open(workspace_id, sid)
    stored = json.dumps(stored_messages(api, workspace_id, sid) or [])
    record(evidence, "3.5", signedOut=signed_out, sameSessions=names_before == names_after, open=[opened.status, (opened.body or {}).get("state")],
           markerFromCos=marker in stored)
    assert signed_out == 401
    assert names_before == names_after
    assert opened.status == 200 and opened.body.get("state") == "cold"
    assert marker in stored, "the conversation must be readable from COS after signing in again"


# ------------------------------------------------------------------ §3.7 the runtime process dies inside a live instance


def test_3_7_killed_runtime_process_is_replaced_not_returned(api, workspace_id, runtime: RuntimePage, rail: RailPage, fresh, evidence):
    sid = new_session(api, workspace_id, "kill-proc")
    ready = continue_ready(api, workspace_id, sid)
    oc = ready["opencodeSessionId"]
    [box] = active_for(api, sid)
    code, _ = sandbox_exec(sandbox_row(box["sandboxId"])["provider_ref"], 'pkill -9 -f "[o]pencode"; echo killed')
    sent = type("Sent", (), {"status": code})
    deadline = time.monotonic() + 120
    dead = 200
    while time.monotonic() < deadline:
        time.sleep(5)
        dead = gateway(api, "GET", f"/api/opencode/api/session/{oc}", sid)["status"]
        if dead >= 500 or dead == 0:
            break
    instances = [i.get("Status") for i in ags_instances_for_sandbox(box["sandboxId"])]
    cont = api.runtime_continue(workspace_id, sid)
    after = continue_ready(api, workspace_id, sid) if cont.status == 200 else {}
    new_box = active_for(api, sid)
    works = gateway(api, "GET", f"/api/opencode/api/session/{after.get('opencodeSessionId')}", sid)["status"] if after else 0
    record(evidence, "3.7 process", prompt=sent.status, gatewayWhileDead=dead, instanceStatus=instances, cont=[cont.status, clip(cont.body)],
           newSandbox=[b["sandboxId"] for b in new_box], oldRow=sandbox_row(box["sandboxId"])["status"], works=works)
    assert dead >= 500 or dead == 0, "the runtime process did not die"
    assert set(instances) & {"RUNNING", "UNHEALTHY"}, "the instance itself must still be up (AGS: UNHEALTHY once its runtime died)"
    assert cont.status == 200 and "endpoint" not in json.dumps(cont.body or {}).lower()
    assert new_box and new_box[0]["sandboxId"] != box["sandboxId"], "a dead runtime must be replaced"
    assert works == 200


# ------------------------------------------------------------------ A7 a deactivated account


def test_A7_suspended_billing_account_gets_402_and_its_sandboxes_are_released(driver, driver2, api, evidence):
    """A7 「停用 → 402」: an administrator suspends account B's billing account through the admin API.

    Account A is made an administrator for the duration of the test (users.role), then restored.
    """
    api_b = BrowserApi(driver2)
    ws_b = workspace_id_from_url(driver2)
    user_a = api.me().body["user"]["id"]
    user_b = api_b.me().body["user"]["id"]
    release_all(api_b)
    running = new_session(api_b, ws_b, "A7-running")
    continue_ready(api_b, ws_b, running)
    live = [r for r in sandbox_rows_for_session(running) if r["status"] in ("bound", "busy")]
    assert live, "B needs a running sandbox before the suspension"
    db_write_own("UPDATE users SET role = 'admin' WHERE id = %s", (user_a,))
    try:
        suspend = api.request("PATCH", "/api/admin/billing/suspension", {"userId": user_b, "suspended": True, "reason": "A7 acceptance"})
        try:
            after_suspend = sandbox_rows_for_session(running)
            events = sandbox_events(live[0]["id"])
            fresh = new_session(api_b, ws_b, "A7-suspended")
            refused = api_b.runtime_continue(ws_b, fresh)
            refused_running = api_b.runtime_continue(ws_b, running)
            fresh_rows = sandbox_rows_for_session(fresh)
            fresh_bindings = binding_count(fresh)
            # What B sees: the card for a suspended account, not the arrears or balance copy.
            driver2.refresh()
            page = RuntimePage(driver2)
            page.wait_present()
            if page.status() == "cold":
                page.click_continue()
            page.wait_billing(timeout=60)
            card_text = driver2.find_element(By.CSS_SELECTOR, "[data-testid='agent-runtime-card']").text
        finally:
            resume = api.request("PATCH", "/api/admin/billing/suspension", {"userId": user_b, "suspended": False})
        resumed = continue_ready(api_b, ws_b, fresh)
    finally:
        db_write_own("UPDATE users SET role = 'user' WHERE id = %s", (user_a,))
    record(evidence, "A7 suspended", suspend=[suspend.status, suspend.body], refused=[refused.status, refused.body],
           refusedRunning=[refused_running.status, (refused_running.body or {}).get("billing")],
           released=[(r["status"], r.get("release_reason")) for r in after_suspend],
           events=[e.get("type") for e in events], freshRows=fresh_rows, freshBindings=fresh_bindings, card=card_text,
           resume=[resume.status, resume.body], resumedState=resumed.get("state"))
    assert suspend.status == 200 and (suspend.body or {}).get("releasedSandboxes") == 1, clip(suspend.text)
    released = [r for r in after_suspend if r["id"] == live[0]["id"]][0]
    assert released["status"] == "terminated" and released.get("release_reason") == "billing_suspended", released
    assert "checkpoint_ok" in [e.get("type") for e in events], "the suspended sandbox is checkpointed before it goes"
    for result in (refused, refused_running):
        assert result.status == 402, f"a suspended account must get 402 (got {result.status})"
        body = result.body or {}
        assert body.get("code") == "billing_rejected", body
        assert (body.get("billing") or {}).get("status") == "suspended" and body["billing"].get("reason") == "account_suspended", body
        assert "A7 acceptance" not in json.dumps(body, ensure_ascii=False), "the administrator's reason is not shown to the user"
    assert fresh_rows == [] and fresh_bindings == 0, "ensure = 0 for a suspended account"
    assert "计费账户已停用" in card_text and "已欠费" not in card_text, card_text
    assert resume.status == 200 and resumed.get("state") == "ready", "resuming the account lets B continue again"


def test_A7_deactivated_user_is_signed_out_and_gets_no_sandbox(driver2, evidence):
    """A deactivated user (users.is_active, not billing) is signed out: 401, and no sandbox. Restored afterwards."""
    api_b = BrowserApi(driver2)
    ws_b = workspace_id_from_url(driver2)
    user_b = api_b.me().body["user"]["id"]
    release_all(api_b)
    sid = new_session(api_b, ws_b, "A7-off")
    db_write_own("UPDATE users SET is_active = 0 WHERE id = %s", (user_b,))
    try:
        refused = api_b.runtime_continue(ws_b, sid)
        me = api_b.me()
    finally:
        db_write_own("UPDATE users SET is_active = 1 WHERE id = %s", (user_b,))
    rows = sandbox_rows_for_session(sid)
    record(evidence, "A7 deactivated", cont=[refused.status, refused.body], me=me.status, rows=rows, bindings=binding_count(sid))
    assert refused.status == 401 and me.status == 401, f"a deactivated user is signed out (got {refused.status})"
    assert rows == [] and binding_count(sid) == 0, "ensure = 0 for a deactivated user"

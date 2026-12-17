"""Does a paused sandbox come back with its workspace intact?

`idle_ttl` only pauses a sandbox: the instance is checkpointed to an AGS snapshot and
the next turn is supposed to resume from it. Nothing in the suite covered that path --
a whole ten-case bio15 pass never paused once, because every case releases at the end
-- so a reaper change could break resume and no test would notice.

Two sentinels, because they answer different questions. One goes in /workspace, which
is a COS mount: it survives a resume whether or not the snapshot restored anything, so
it only shows the workspace was reattached. The other goes in /tmp, which lives inside
the instance: only a real checkpoint restore brings it back. If the workspace sentinel
survives and the /tmp one does not, "resume" is a fresh sandbox with the old mount --
and the AGS snapshot, with the account quota it occupies, is buying nothing.

    SANDBOX_IDLE_TTL_SEC=120 on the target, or the wait is 30 minutes. The broker
    sweeps every 60s, so allow at least idle_ttl + 60s.

    ACCEPT_BASE_URL=https://pre.innoscale.cn python3 bio_resume_check.py
"""

import json
import os
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bio_showcase_http as b  # noqa: E402


def turn(oc: str, sid: str, text: str, timeout_s: int) -> dict:
    """One prompt on an existing session, waited out through the event stream."""
    w = b.Watch(oc, sid)
    time.sleep(2)
    status, _, _ = b.call("POST", f"/api/opencode/api/session/{oc}/prompt",
                          {"text": text, "delivery": "queue"}, {"x-innoscale-session": sid}, timeout=300)
    start = time.time()
    while time.time() - start < timeout_s and not w.main_ended():
        time.sleep(5)
    w.stop = True
    return {"prompt": status, "timedOut": not w.main_ended(), "text": w.text,
            "tools": len(w.tools), "errors": w.errors[-3:]}


def sandbox_status(sid: str) -> str | None:
    _, me, _ = b.call("GET", "/api/sandbox/me")
    for box in (me or {}).get("sandboxes") or []:
        if box.get("sessionId") == sid:
            return box.get("status")
    return None


def main() -> int:
    token = f"RESUME-{uuid.uuid4().hex[:12].upper()}"
    out: dict = {"token": token}
    wid = b.workspace_id()
    _, s, _ = b.call("POST", f"/api/workspaces/{wid}/agent-sessions", {"name": f"resume check {token}"})
    sid = (s or {}).get("id") or (s or {}).get("session", {}).get("id")
    out["productSessionId"] = sid
    out["continue"] = b.call("POST", f"/api/workspaces/{wid}/agent-sessions/{sid}/runtime",
                             {"intent": "continue"}, timeout=300)[0]
    g: dict = {}
    start = time.time()
    while time.time() - start < 600:
        g = b.call("GET", f"/api/workspaces/{wid}/agent-sessions/{sid}/runtime")[1] or {}
        if g.get("state") in ("ready", "failed", "error"):
            break
        time.sleep(3)
    out["runtime"] = {k: g.get(k) for k in ("state", "runtimePin", "error")}
    if g.get("state") != "ready":
        out["error"] = "runtime not ready"
        print("EVIDENCE " + json.dumps(out, ensure_ascii=False))
        return 1
    oc = g["opencodeSessionId"]

    out["write"] = turn(oc, sid, "Run exactly this one shell command and show its raw output, nothing else:\n"
                                 f"printf '%s' {token} > /workspace/resume-sentinel.txt; "
                                 f"printf '%s' {token} > /tmp/resume-sentinel.txt; "
                                 "cat /workspace/resume-sentinel.txt; echo; cat /tmp/resume-sentinel.txt",
                        int(os.environ.get("RESUME_WRITE_TIMEOUT_S", "240")))
    out["wroteSentinel"] = (out["write"].get("text") or "").count(token) >= 2

    # The reaper pauses on its own sweep; poll rather than guess the moment.
    deadline = time.time() + int(os.environ.get("RESUME_PAUSE_WAIT_S", "600"))
    seen: list[str] = []
    while time.time() < deadline:
        status = sandbox_status(sid)
        if status and (not seen or seen[-1] != status):
            seen.append(status)
            print(f"[resume] status={status} at {round(time.time() - start)}s", flush=True)
        if status == "paused":
            break
        time.sleep(15)
    out["statusSeen"] = seen
    out["paused"] = seen[-1:] == ["paused"]
    if not out["paused"]:
        out["error"] = f"sandbox never paused (saw {seen}); is SANDBOX_IDLE_TTL_SEC low enough?"
        print("EVIDENCE " + json.dumps(out, ensure_ascii=False))
        return 1

    out["resumeStartedAt"] = time.time()
    out["resume"] = b.call("POST", f"/api/workspaces/{wid}/agent-sessions/{sid}/runtime",
                           {"intent": "continue"}, timeout=300)[0]
    g2: dict = {}
    start2 = time.time()
    while time.time() - start2 < 600:
        g2 = b.call("GET", f"/api/workspaces/{wid}/agent-sessions/{sid}/runtime")[1] or {}
        if g2.get("state") in ("ready", "failed", "error"):
            break
        time.sleep(3)
    # The POST blocks while the instance comes back, so timing only the poll loop that
    # follows reports 0.0s for a resume that took a minute.
    out["resume_s"] = round(time.time() - out["resumeStartedAt"], 1)
    out["resumePollOnly_s"] = round(time.time() - start2, 1)
    out["runtimeAfter"] = {k: g2.get(k) for k in ("state", "runtimePin", "error")}
    if g2.get("state") != "ready":
        out["error"] = "runtime not ready after resume"
        print("EVIDENCE " + json.dumps(out, ensure_ascii=False))
        return 1

    out["read"] = turn(g2["opencodeSessionId"], sid, "Run exactly this one shell command and show its raw output, nothing else:\n"
                                                      "echo WS=$(cat /workspace/resume-sentinel.txt 2>&1); "
                                                      "echo TMP=$(cat /tmp/resume-sentinel.txt 2>&1)",
                       int(os.environ.get("RESUME_READ_TIMEOUT_S", "240")))
    text = out["read"].get("text") or ""
    out["workspaceSurvived"] = f"WS={token}" in text
    out["instanceSurvived"] = f"TMP={token}" in text
    # The workspace alone is the weaker claim: the mount would carry it either way.
    out["survived"] = out["workspaceSurvived"]
    if os.environ.get("RESUME_KEEP_SANDBOX") != "1":
        out["release"] = b.call("POST", f"/api/sandbox/sessions/{sid}/release", {}, timeout=300)[0]
    print("EVIDENCE " + json.dumps(out, ensure_ascii=False))
    return 0 if out["survived"] else 1


if __name__ == "__main__":
    sys.exit(main())

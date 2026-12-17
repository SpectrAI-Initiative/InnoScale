"""Run one bio-harness showcase case on a deployed stack through the product.

The case prompt goes through the product's own path: a new agent session, the
runtime started by "continue", the prompt sent through the Gateway. A watcher
inside the logged-in page follows the runtime's event stream, answers every
permission request with "once" (a person would click Allow), and records tool
calls, the reply text and how the turn ended.

Usage (from accept/dialogue-lifecycle-selenium, with the usual ACCEPT_* env):
    python tools/bio_showcase.py probe                 # look inside the runtime image
    python tools/bio_showcase.py case-02-protocol      # run one case
Evidence lands in reports/bio-<case>-<ts>.json.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from config import load_config  # noqa: E402
from lib.api_client import BrowserApi  # noqa: E402
from lib.auth import ensure_logged_in  # noqa: E402
from lib.browser import create_driver  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
CASES = ROOT / "resource" / "bio-harness" / "cases"
IMAGE_CASES = "/opt/innoscale/bio-cases"

PROBE_PROMPT = (
    "Run these shell commands one by one and show me their raw output, nothing else:\n"
    "1. pwd; ls -la\n"
    f"2. ls -la {IMAGE_CASES} {IMAGE_CASES}/*/ {IMAGE_CASES}/*/input 2>&1 | head -80\n"
    "3. ls -la ~/.config/opencode /opt/innoscale 2>&1 | head -40\n"
    "4. env | cut -d= -f1 | sort | tr '\\n' ' '\n"
    "5. which python3 node opencode; python3 -c 'import Bio, pydna, fitz; print(\"py deps ok\")' 2>&1 | tail -1\n"
    "Report which agent and model you are running as."
)

WATCH_JS = r"""
const [ocSession, productSession] = arguments;
const done = arguments[arguments.length - 1];
const w = window.__bio = { text: "", tools: [], perms: [], ends: [], errors: [], events: 0, started: Date.now(), childSeen: [], childEnded: [] };
const headers = { "x-innoscale-session": productSession };
async function reply(id) {
  try {
    const r = await fetch(`/api/opencode/api/session/${encodeURIComponent(ocSession)}/permission/${encodeURIComponent(id)}/reply`, {
      method: "POST", credentials: "same-origin",
      headers: { ...headers, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ decision: "once" }),
    });
    w.perms.push({ id, status: r.status, at: Date.now() - w.started });
  } catch (e) { w.errors.push("reply " + String(e)); }
}
function handle(ev) {
  const d = ev.data || {};
  if (ev.type === "server.connected") return;
  w.events += 1;
  const childId = d.sessionID && d.sessionID !== ocSession ? d.sessionID : null;
  // Which child sessions opened and which reported an end: a turn that finishes
  // with one still open is the "awaiting the verifier" stall, and every other
  // signal (exit, timedOut, errors, perms) still reads as a clean pass.
  if (childId) { w.child = (w.child || 0) + 1; if (!w.childSeen.includes(childId)) w.childSeen.push(childId); }
  switch (ev.type) {
    case "permission.asked": w.perms.push({ asked: d.action, res: (d.resources || []).slice(0, 2), session: d.sessionID }); reply(d.id); break;
    case "session.text.delta": if (d.sessionID === ocSession) w.text += d.delta || ""; break;
    case "session.text.started": if (d.sessionID === ocSession) w.text += "\n\n"; break;
    case "session.tool.called":
      w.tools.push({ at: Math.round((Date.now() - w.started) / 1000), session: d.sessionID === ocSession ? "main" : "child", tool: d.tool || d.name || "", input: JSON.stringify(d.input || {}).slice(0, 300) });
      break;
    case "session.execution.succeeded": case "session.execution.failed": case "session.execution.interrupted":
      w.ends.push({ type: ev.type, session: d.sessionID === ocSession ? "main" : "child", at: Math.round((Date.now() - w.started) / 1000), error: d.error ? JSON.stringify(d.error).slice(0, 400) : undefined });
      if (childId && !w.childEnded.includes(childId)) w.childEnded.push(childId);
      break;
  }
}
(async () => {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const res = await fetch("/api/opencode/api/event", { credentials: "same-origin", headers: { ...headers, accept: "text/event-stream" } });
      if (!res.ok) { w.errors.push("event " + res.status); await new Promise(r => setTimeout(r, 3000)); continue; }
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
      for (;;) {
        const { value, done: fin } = await reader.read(); if (fin) break;
        buf += dec.decode(value, { stream: true });
        for (let i = buf.indexOf("\n\n"); i !== -1; i = buf.indexOf("\n\n")) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of frame.split("\n")) if (line.startsWith("data:")) { try { handle(JSON.parse(line.slice(5).trim())); } catch (e) {} }
        }
      }
      w.errors.push("event stream closed");
    } catch (e) { w.errors.push("event " + String(e)); }
    await new Promise(r => setTimeout(r, 2000));
  }
})();
done(true);
"""


RECORDED = re.compile(r"/opt/dshopt/ws/q-[A-Za-z0-9]+/(?P<rest>[^\s)\"']+)")


def staged_prompt(case: str) -> str:
    """The question as stage-case.py writes solver-prompt.txt: recorded paths point into /workspace."""
    prompt = (CASES / case / "input" / "prompt.txt").read_text(encoding="utf-8")
    for match in dict.fromkeys(m.group(0) for m in RECORDED.finditer(prompt)):
        prompt = prompt.replace(match, "/workspace/" + RECORDED.match(match).group("rest"))
    return prompt


def setup_prompt(case: str) -> str:
    keep = " ".join(f"! -name {n}" for n in (".keep", ".skills", ".tmp", ".archive", "bio_tools.py", "deepseek_search_mcp.py"))
    stamp = time.strftime("%Y%m%d-%H%M%S")
    return (
        "Run exactly this one shell command and show its raw output, nothing else:\n"
        f"mkdir -p /workspace/.archive/{stamp} && find /workspace -mindepth 1 -maxdepth 1 {keep} "
        f"-exec mv -t /workspace/.archive/{stamp} {{}} + ; "
        # stage-case.py copies with shutil.copy, whose chmod the COS (virtiofs) workspace mount refuses
        # (EPERM); copyfile writes the same bytes without it.
        "python3 -c \"import runpy, shutil, sys; shutil.copy = shutil.copyfile; "
        f"sys.argv = ['stage-case.py', '{IMAGE_CASES}/{case}', '/workspace']; "
        "runpy.run_path('/opt/innoscale/bio-harness/stage-case.py', run_name='__main__')\" && ls -la /workspace"
    )


def patient(d):
    """Give the WebDriver connection 10 minutes per command (the default is 120 s).

    A slow line to the stack makes the first page load alone take over two minutes.
    """
    executor = d.command_executor
    executor._client_config.timeout = 600
    executor._conn = executor._get_connection_manager()
    d.set_page_load_timeout(600)
    return d


SNAP = [str(Path.home() / "work/tencent-db/.venv/bin/python"), str(Path.home() / "work/tencent-db/ags_snap.py")]


def snapshots() -> set[str]:
    out = subprocess.run(SNAP + ["list"], cwd=Path(SNAP[1]).parent, capture_output=True, text=True, check=True).stdout
    return {s["id"] for s in json.loads(out)}


def release_and_drop_snapshot(api: BrowserApi, sid: str) -> dict:
    """Release, then delete the AGS snapshot that release just made.

    Pre's AGS account allows 10 runtime snapshots and the broker keeps one per released
    session until it is resumed, so a run of test sessions would use them all up and
    block every new sandbox. Only snapshots that appeared during this release go.
    """
    before = snapshots()
    rel = api.release(sid)
    time.sleep(3)
    new = sorted(snapshots() - before)
    if new:
        subprocess.run(SNAP + ["delete", *new], cwd=Path(SNAP[1]).parent, capture_output=True, text=True, check=True)
    return {"status": rel.status, "droppedSnapshots": new}


def _mark_stall(ev: dict) -> None:
    """Flag a turn that ended while a child session was still running.

    OpenCode 2.4.3 runs `subagent` asynchronously, so the primary can end its
    turn to wait for the blind `verifier` and leave an "awaiting the verifier"
    stub as the answer. `exit`, `timedOut`, `errors` and `perms` all still read
    as a clean pass, so this is the only signal that tells the two apart.
    """
    w = ev.get("watch") or {}
    if not any(e.get("session") == "main" for e in (w.get("ends") or [])):
        return  # the turn has not ended yet; nothing to judge
    pending = sorted(set(w.get("childSeen") or []) - set(w.get("childEnded") or []))
    ev["childrenPending"] = pending
    ev["stalled"] = bool(pending)
    if pending:
        print(f"[{ev.get('name', '?')}] STALLED: turn ended with {len(pending)} child session(s) still running: {', '.join(pending)}", flush=True)


def run_session(d, api: BrowserApi, wid: str, name: str, prompt: str, timeout_s: int, ev: dict) -> dict:
    t0 = time.time()
    s = api.create_session(wid, name).body
    sid = (s or {}).get("id") or (s or {}).get("session", {}).get("id")
    ev["productSessionId"] = sid
    ev["continue"] = api.runtime_continue(wid, sid).status
    g: dict = {}
    for _ in range(140):
        g = api.runtime_get(wid, sid).body or {}
        if g.get("state") in ("ready", "failed", "error"):
            break
        time.sleep(3)
    ev["ready_s"] = round(time.time() - t0, 1)
    ev["runtime"] = {k: g.get(k) for k in ("state", "runtimePin", "error", "opencodeSessionId")}
    if g.get("state") != "ready":
        raise RuntimeError(f"runtime not ready: {g}")
    oc = g["opencodeSessionId"]
    d.execute_async_script(WATCH_JS, oc, sid)
    time.sleep(2)
    sent = api.gateway_prompt(sid, oc, prompt)
    ev["prompt"] = {"status": sent.status, "chars": len(prompt)}
    print(f"[{name}] ready in {ev['ready_s']}s, prompt {sent.status}, session {sid}", flush=True)
    last = -1
    while time.time() - t0 < timeout_s:
        time.sleep(20)
        w = d.execute_script("return window.__bio && {tools: window.__bio.tools.length, ends: window.__bio.ends, text: window.__bio.text.length, perms: window.__bio.perms.length, errors: window.__bio.errors.slice(-3)}")
        if w["tools"] != last:
            print(f"[{name}] {round(time.time() - t0)}s tools={w['tools']} perms={w['perms']} text={w['text']} errors={w['errors']}", flush=True)
            last = w["tools"]
        if any(e["session"] == "main" for e in w["ends"]):
            break
    else:
        ev["timedOut"] = True
    ev["watch"] = d.execute_script("return window.__bio")
    _mark_stall(ev)
    ev["elapsed_s"] = round(time.time() - t0, 1)
    if os.environ.get("BIO_KEEP_SANDBOX") != "1":
        ev["release"] = release_and_drop_snapshot(api, sid)
    return ev


def main() -> int:
    case = sys.argv[1] if len(sys.argv) > 1 else "probe"
    timeout_s = int(os.environ.get("BIO_CASE_TIMEOUT_S", "4200"))
    cfg = load_config()
    d = patient(create_driver(cfg))
    ev: dict = {"case": case, "base": cfg.base_url, "account": (cfg.email or "?")[:2] + "***"}
    try:
        ensure_logged_in(d, cfg)
        d.set_script_timeout(120)
        api = BrowserApi(d, timeout_ms=120_000)
        ws = api.workspaces().body
        ws = ws if isinstance(ws, list) else ws.get("workspaces", [])
        wid = ws[0]["id"]
        if case == "probe":
            run_session(d, api, wid, f"bio probe {time.strftime('%H%M')}", os.environ.get("BIO_PROBE_PROMPT") or PROBE_PROMPT, timeout_s, ev)
        else:
            ev["setup"] = run_session(d, api, wid, f"bio setup {case} {time.strftime('%H%M')}", setup_prompt(case), 600, {})
            setup_text = (ev["setup"].get("watch") or {}).get("text", "")
            if "solver-prompt.txt" not in setup_text:
                raise RuntimeError("staging did not report solver-prompt.txt: " + setup_text[-800:])
            run_session(d, api, wid, f"bio {case} {time.strftime('%H%M')}", staged_prompt(case), timeout_s, ev)
    except Exception as e:  # keep evidence on failure
        ev["error"] = f"{type(e).__name__}: {e}"[:2000]
        try:
            ev["watch"] = ev.get("watch") or d.execute_script("return window.__bio || null")
            _mark_stall(ev)
        except Exception:
            pass
    finally:
        d.quit()
    out = Path(__file__).resolve().parents[1] / "reports" / f"bio-{case}-{int(time.time())}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(ev, ensure_ascii=False, indent=1), encoding="utf-8")
    w = ev.get("watch") or {}
    print(f"[{case}] done in {ev.get('elapsed_s')}s ends={w.get('ends')} tools={len(w.get('tools') or [])} error={ev.get('error')} -> {out}")
    return 0 if not ev.get("error") else 1


if __name__ == "__main__":
    sys.exit(main())

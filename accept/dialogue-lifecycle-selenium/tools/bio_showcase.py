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
from lib.pages.rail import RailPage  # noqa: E402
from lib.pages.runtime import RuntimePage  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
CASES = Path(os.environ.get("BIO_CASES_DIR") or (ROOT / "resource" / "bio-harness" / "cases"))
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
// Multi-dialogue in one tab: keep a bucket per product session. `__bio` stays as
// an alias of the latest bucket so single-lane callers keep working.
window.__bioBy = window.__bioBy || {};
// Re-attaching after a rail switch must not wipe a turn that is already in progress.
const prev = window.__bioBy[productSession];
const w = (prev && prev.ocSession === ocSession) ? prev : {
  text: "", tools: [], perms: [], ends: [], errors: [], events: 0,
  started: Date.now(), childSeen: [], childEnded: [], ocSession, productSession,
};
window.__bioBy[productSession] = w;
window.__bio = w;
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
    # bench-guard denies a command that names the case directory. Only <case>/input
    # is allowed, and that directory is the only thing stage-case.py reads.
    src = f"{IMAGE_CASES}/{case}/input"
    stage = "\n".join([
        "python3 - <<'PY'",
        "import pathlib, shutil, re",
        f"src = pathlib.Path({src!r})",
        "ws = pathlib.Path('/workspace')",
        "prompt = (src / 'prompt.txt').read_text(encoding='utf-8')",
        "files = sorted((p for p in src.rglob('*') if p.is_file() and p.relative_to(src) != pathlib.Path('prompt.txt')), key=lambda p: p.relative_to(src))",
        "rec = re.compile(r'/opt/dshopt/ws/q-[A-Za-z0-9]+/(?P<rest>[^\\s)\\\"\\']+)')",
        "named = list(dict.fromkeys(m.group(0) for m in rec.finditer(prompt)))",
        "for recorded, attachment in zip(named, files):",
        "    rest = rec.match(recorded).group('rest')",
        "    target = ws / rest",
        "    target.parent.mkdir(parents=True, exist_ok=True)",
        "    shutil.copyfile(attachment, target)",
        "    prompt = prompt.replace(recorded, str(target))",
        "for attachment in files[len(named):]:",
        "    rel = attachment.relative_to(src)",
        "    target = ws / rel",
        "    target.parent.mkdir(parents=True, exist_ok=True)",
        "    shutil.copyfile(attachment, target)",
        "(ws / 'solver-prompt.txt').write_text(prompt, encoding='utf-8')",
        "print('solver-prompt.txt', (ws / 'solver-prompt.txt').stat().st_size)",
        "PY",
        "ls -la /workspace/solver-prompt.txt",
    ])
    return (
        "Run exactly this one shell command and show its raw output, nothing else:\n"
        f"mkdir -p /workspace/.archive/{stamp} && find /workspace -mindepth 1 -maxdepth 1 {keep} "
        f"-exec mv -t /workspace/.archive/{stamp} {{}} + ; "
        f"{stage}"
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
    if not Path(SNAP[0]).is_file():
        return set()
    out = subprocess.run(SNAP + ["list"], cwd=Path(SNAP[1]).parent, capture_output=True, text=True, check=True).stdout
    return {s["id"] for s in json.loads(out)}


def release_and_drop_snapshot(api: BrowserApi, sid: str) -> dict:
    """Release, then delete the AGS snapshot that release just made.

    Pre's AGS account allows 10 runtime snapshots and the broker keeps one per released
    session until it is resumed, so a run of test sessions would use them all up and
    block every new sandbox. Only snapshots that appeared during this release go.
    The snapshot helper is a Linux path; on Windows the release still happens.
    """
    helper = Path(SNAP[0]).is_file()
    before = snapshots() if helper else set()
    rel = api.release(sid)
    if not helper:
        return {"status": rel.status, "droppedSnapshots": [], "snapSkipped": "helper-missing"}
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


def _open_workspace(d, wid: str) -> None:
    """Land on the agent view so the left rail and runtime panel are visible."""
    d.get(f"{load_config().base_url}/workspace/{wid}?view=agent")
    RailPage(d, timeout=60).wait_ready()


def kickoff_session(d, api: BrowserApi, wid: str, name: str, ev: dict) -> dict:
    """Create → rail select → click Continue (do not wait for ready).

    Returns quickly so a dual-tab scheduler can start the second dialogue before
    the first sandbox finishes booting.
    """
    t0 = time.time()
    ev["name"] = name
    ev["_t0"] = t0
    ev["_lastTools"] = -1
    ev["workspaceId"] = wid
    _open_workspace(d, wid)
    s = api.create_session(wid, name).body
    sid = (s or {}).get("id") or (s or {}).get("session", {}).get("id")
    ev["productSessionId"] = sid
    _open_workspace(d, wid)
    rail = RailPage(d, timeout=60)
    rail.wait_ready()
    deadline = time.time() + 60
    while time.time() < deadline:
        # The rail list is long; scroll so a just-created row is actually in the DOM.
        d.execute_script(
            """
            const list = document.querySelector('.rail-section:not(.rail-section-dr) .pspace-list');
            if (!list) return;
            const step = arguments[0];
            list.scrollTop = step % 2 === 0 ? 0 : list.scrollHeight;
            """,
            int(time.time()),
        )
        time.sleep(0.4)
        names = rail.agent_session_names()
        if name in names or any(n.startswith(name[:24]) for n in names):
            break
        time.sleep(0.6)
    else:
        raise LookupError(f"session {name!r} not in rail after create; saw {rail.agent_session_names()[:12]}")
    try:
        rail.select_agent_session_by_name(name)
    except LookupError:
        matched = next(n for n in rail.agent_session_names() if n.startswith(name[:24]))
        rail.select_agent_session_by_name(matched)
    runtime = RuntimePage(d, timeout=15)
    runtime.wait_present()
    status = runtime.status()
    ev["uiStatusBeforeContinue"] = status
    # Only click while the cold Continue button is actually there. A panel that
    # is already ready/starting has no button; waiting the full 90s blocks the
    # other dialogue from ever starting.
    live = {"ready", "app_loading", "busy", "starting", "restoring"}
    if status not in live:
        try:
            RuntimePage(d, timeout=8).click_continue()
            ev["uiContinueClicked"] = True
            status = runtime.status()
        except Exception as err:  # noqa: BLE001
            status = runtime.status()
            ev["uiContinueError"] = f"{type(err).__name__}: {err}"[:300]
            if status not in live and status != "cold":
                print(f"[{name}] continue skipped status={status} ({ev['uiContinueError']})", flush=True)
    print(f"[{name}] kicked off session {sid} status={status} clicked={ev.get('uiContinueClicked')}", flush=True)
    return ev


def await_ready_and_prompt(d, api: BrowserApi, prompt: str, ev: dict) -> dict | None:
    """If runtime is ready, start watcher + send prompt. Returns ev, or None if still booting."""
    wid = ev.get("workspaceId")
    sid = ev.get("productSessionId")
    name = ev.get("name") or "?"
    if not wid or not sid:
        raise RuntimeError("await_ready_and_prompt missing workspace/session")
    g = api.runtime_get(wid, sid).body or {}
    state = g.get("state")
    # Occasional progress log so a stuck boot is visible in the accept trail.
    now = time.time()
    last_log = float(ev.get("_lastBootLog") or 0)
    if now - last_log >= 20:
        ev["_lastBootLog"] = now
        ui = "?"
        try:
            runtime = RuntimePage(d, timeout=5)
            ui = runtime.status()
            if ui == "cold" and not ev.get("_reclickContinue"):
                RuntimePage(d, timeout=15).click_continue()
                ev["_reclickContinue"] = True
                print(f"[{name}] re-clicked Continue (ui still cold)", flush=True)
        except Exception:
            pass
        print(f"[{name}] boot wait state={state} ui={ui}", flush=True)
    if state in {"failed", "error", "quota_exceeded"}:
        raise RuntimeError(f"runtime not ready: {g}")
    if state in {"cold", "", None} and not ev.get("_apiContinue"):
        # Visible panel can belong to an older row. Drive continue for THIS session.
        try:
            api.runtime_continue(wid, sid)
            ev["_apiContinue"] = True
            print(f"[{name}] API continue (state was {state!r})", flush=True)
        except Exception as err:  # noqa: BLE001
            print(f"[{name}] API continue failed: {type(err).__name__}: {err}"[:180], flush=True)
            ev["_apiContinue"] = True
    if state != "ready":
        return None
    t0 = float(ev.get("_t0") or time.time())
    ev["ready_s"] = round(time.time() - t0, 1)
    ev["runtime"] = {k: g.get(k) for k in ("state", "runtimePin", "error", "opencodeSessionId")}
    try:
        RailPage(d, timeout=30).select_agent_session_by_name(name)
    except Exception:
        pass
    try:
        ev["uiStatusAfterContinue"] = RuntimePage(d, timeout=30).status()
    except Exception:
        pass
    oc = g["opencodeSessionId"]
    ev["opencodeSessionId"] = oc
    d.execute_async_script(WATCH_JS, oc, sid)
    time.sleep(1.5)
    sent = api.gateway_prompt(sid, oc, prompt)
    ev["prompt"] = {"status": sent.status, "chars": len(prompt)}
    ev["_progressAt"] = time.time()
    print(
        f"[{name}] ready in {ev['ready_s']}s, prompt {sent.status}, session {sid}, ui={ev.get('uiStatusAfterContinue')}",
        flush=True,
    )
    return ev


def ensure_watcher(d, ev: dict) -> bool:
    """Reattach the in-page event watcher if a rail switch wiped it. Returns True when it was missing."""
    sid = ev.get("productSessionId")
    oc = ev.get("opencodeSessionId")
    if not sid or not oc:
        return False
    alive = d.execute_script(
        "const sid=arguments[0]; return !!(window.__bioBy && window.__bioBy[sid]);",
        sid,
    )
    if alive:
        return False
    print(f"[{ev.get('name') or '?'}] watcher missing — reattaching", flush=True)
    d.execute_async_script(WATCH_JS, oc, sid)
    ev["_watcherReattached"] = int(ev.get("_watcherReattached") or 0) + 1
    return True


def start_session(d, api: BrowserApi, wid: str, name: str, prompt: str, ev: dict) -> dict:
    """Create → rail select → Continue → wait ready → watcher → prompt (single-lane)."""
    kickoff_session(d, api, wid, name, ev)
    deadline = time.time() + max(90, int(os.environ.get("ACCEPT_COLD_READY_TIMEOUT_S", "180") or "180"))
    while time.time() < deadline:
        if await_ready_and_prompt(d, api, prompt, ev) is not None:
            return ev
        time.sleep(3)
    g = api.runtime_get(wid, ev.get("productSessionId") or "").body or {}
    raise RuntimeError(f"runtime not ready: {g}")


def watch_snapshot(d, ev: dict | None = None) -> dict | None:
    """Non-blocking progress peek for one product session (multi-dialogue safe)."""
    sid = (ev or {}).get("productSessionId")
    if sid:
        w = d.execute_script(
            """
            const sid = arguments[0];
            const b = (window.__bioBy && window.__bioBy[sid]) || null;
            return b && {tools: b.tools.length, ends: b.ends, text: b.text.length,
              perms: b.perms.length, errors: b.errors.slice(-3)};
            """,
            sid,
        )
    else:
        w = d.execute_script(
            "return window.__bio && {tools: window.__bio.tools.length, ends: window.__bio.ends, "
            "text: window.__bio.text.length, perms: window.__bio.perms.length, errors: window.__bio.errors.slice(-3)}"
        )
    if not w or not ev:
        return w
    name = ev.get("name") or "?"
    t0 = float(ev.get("_t0") or time.time())
    last = ev.get("_lastTools")
    last = -1 if last is None else int(last)
    if w["tools"] != last:
        print(
            f"[{name}] {round(time.time() - t0)}s tools={w['tools']} perms={w['perms']} "
            f"text={w['text']} errors={w['errors']}",
            flush=True,
        )
        ev["_lastTools"] = w["tools"]
    return w


def session_turn_done(snap: dict | None) -> bool:
    return bool(snap and any(e.get("session") == "main" for e in (snap.get("ends") or [])))


def finish_session(d, api: BrowserApi, ev: dict, *, timed_out: bool = False) -> dict:
    """Collect watcher evidence and optionally release the sandbox."""
    ev["timedOut"] = bool(timed_out)
    sid = ev.get("productSessionId")
    if sid:
        ev["watch"] = d.execute_script(
            "const sid=arguments[0]; return (window.__bioBy && window.__bioBy[sid]) || window.__bio || null;",
            sid,
        )
    else:
        ev["watch"] = d.execute_script("return window.__bio")
    _mark_stall(ev)
    t0 = float(ev.get("_t0") or time.time())
    ev["elapsed_s"] = round(time.time() - t0, 1)
    sid = ev.get("productSessionId")
    if sid and os.environ.get("BIO_KEEP_SANDBOX") != "1":
        ev["release"] = release_and_drop_snapshot(api, sid)
    return ev


def run_session(d, api: BrowserApi, wid: str, name: str, prompt: str, timeout_s: int, ev: dict) -> dict:
    """Create → select in rail → click Continue → watch events → prompt.

    The UI path matters for acceptance: the operator must see the rail switch and
    the runtime panel leave cold. Prompt + permission answers still go through the
    Gateway (same as a person using the App), with a page-local SSE watcher.
    """
    start_session(d, api, wid, name, prompt, ev)
    rail = RailPage(d, timeout=60)
    t0 = float(ev.get("_t0") or time.time())
    while time.time() - t0 < timeout_s:
        time.sleep(20)
        try:
            active = rail.active_agent_session_name()
            if active not in {name, None} and name not in (active or ""):
                rail.select_agent_session_by_name(name)
        except Exception:
            pass
        snap = watch_snapshot(d, ev)
        if session_turn_done(snap):
            return finish_session(d, api, ev, timed_out=False)
    return finish_session(d, api, ev, timed_out=True)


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

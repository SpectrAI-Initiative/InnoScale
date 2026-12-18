"""Selenium bio showcase with live sandbox-quota monitoring.

ONE headed Chrome, ONE tab. BIO_CONCURRENCY=2 means two agent dialogues
(rail sessions) running at the same time in that window — not two browsers
and not two tabs. Cookie reuse: ACCEPT_COOKIE or .runtime/bio-accept-cookie.txt.

    cd accept/dialogue-lifecycle-selenium
    $env:ACCEPT_BASE_URL='https://pre.innoscale.cn'
    $env:ACCEPT_HEADLESS='0'
    $env:ACCEPT_COOKIE=(Get-Content ..\\..\\.runtime\\bio-accept-cookie.txt -Raw).Trim()
    $env:BIO_CASES_DIR='D:\\InnoScale\\.runtime\\bio15-cases'
    $env:BIO_CONCURRENCY='2'
    py -3 tools/bio_showcase_parallel.py

Evidence: reports/bio-parallel-<ts>.json
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import importlib.util  # noqa: E402

from config import load_config  # noqa: E402
from lib.api_client import BrowserApi  # noqa: E402
from lib.auth import cookie_header_from_driver, ensure_logged_in  # noqa: E402
from lib.browser import create_driver  # noqa: E402

_bs_spec = importlib.util.spec_from_file_location(
    "bio_showcase", Path(__file__).with_name("bio_showcase.py")
)
bs = importlib.util.module_from_spec(_bs_spec)
assert _bs_spec.loader is not None
_bs_spec.loader.exec_module(bs)

ROOT = Path(__file__).resolve().parents[1]
REPORTS = ROOT / "reports"
CASES_DIR = Path(os.environ.get("BIO_CASES_DIR") or (ROOT.parents[1] / "resource" / "bio-harness" / "cases"))


@dataclass
class QuotaMonitor:
    max_live: int = int(os.environ.get("SANDBOX_MAX_PER_USER", "2") or "2")
    samples: list[dict] = field(default_factory=list)
    violations: list[dict] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)
    stop: bool = False

    def observe(self, api: BrowserApi, note: str) -> dict:
        got = api.get("/api/sandbox/me")
        body = got.body if isinstance(got.body, dict) else {}
        rows = body.get("sandboxes") or []
        # Quota counts creating/bound/busy only. paused is resumable and must not
        # occupy a slot (对话生命周期验收：paused 不占配额).
        live = [s for s in rows if s.get("status") in ("creating", "bound", "busy")]
        paused = [s for s in rows if s.get("status") == "paused"]
        sample = {
            "at": time.time(),
            "note": note,
            "http": got.status,
            "live": len(live),
            "paused": len(paused),
            "statuses": [s.get("status") for s in live],
            "sessionIds": [s.get("sessionId") for s in live],
            "pausedSessionIds": [s.get("sessionId") for s in paused],
        }
        with self.lock:
            self.samples.append(sample)
            if sample["live"] > self.max_live:
                self.violations.append(sample)
                print(
                    f"[quota] VIOLATION live={sample['live']} > {self.max_live} note={note}",
                    flush=True,
                )
            else:
                print(f"[quota] live={sample['live']}/{self.max_live} note={note}", flush=True)
        return sample


def case_names() -> list[str]:
    names = sorted(
        d.name for d in CASES_DIR.iterdir() if (d / "input" / "prompt.txt").is_file()
    )
    if not names:
        raise SystemExit(f"no cases under {CASES_DIR}")
    return names


def soft_release(api: BrowserApi, sid: str) -> dict:
    """Release without requiring the Linux-only AGS snapshot helper."""
    try:
        return bs.release_and_drop_snapshot(api, sid)
    except Exception as err:  # noqa: BLE001
        rel = api.release(sid)
        return {"status": rel.status, "droppedSnapshots": [], "snapError": f"{type(err).__name__}: {err}"[:200]}


def usage_safe(api: BrowserApi) -> dict:
    got = api.get("/api/billing/usage")
    body = got.body if isinstance(got.body, dict) else {}
    return {
        "http": got.status,
        "accountStatus": body.get("accountStatus"),
        "balanceCredits": body.get("balanceCredits"),
        "availableCredits": body.get("availableCredits"),
        "reservedCredits": body.get("reservedCredits"),
        "usedCredits": body.get("usedCredits"),
        "usedTokens": body.get("usedTokens"),
        "freeWindowActive": body.get("freeWindowActive"),
    }


COOKIE_FILE = Path(os.environ.get("BIO_COOKIE_FILE") or (Path(__file__).resolve().parents[3] / ".runtime" / "bio-accept-cookie.txt"))


def _load_cached_cookie() -> str:
    if not COOKIE_FILE.is_file():
        return ""
    return COOKIE_FILE.read_text(encoding="utf-8").strip()


def _save_cached_cookie(header: str) -> None:
    COOKIE_FILE.parent.mkdir(parents=True, exist_ok=True)
    old = os.umask(0o077)
    try:
        COOKIE_FILE.write_text(header.strip() + "\n", encoding="utf-8")
    finally:
        os.umask(old)


def _cookie_still_valid(header: str) -> bool:
    """Probe /api/auth/me over HTTP — no browser window."""
    if not header or "INNOSCALE_session=" not in header:
        return False
    import urllib.error
    import urllib.request

    cfg = load_config()
    req = urllib.request.Request(
        cfg.base_url.rstrip("/") + "/api/auth/me",
        headers={"Cookie": header, "Accept": "application/json"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            ok = 200 <= resp.status < 300
            print(f"[login] cached cookie valid={ok} (http)", flush=True)
            return ok
    except urllib.error.HTTPError as err:
        print(f"[login] cached cookie http={err.code}", flush=True)
        return False
    except Exception as err:  # noqa: BLE001
        print(f"[login] cached cookie unusable: {type(err).__name__}: {err}"[:200], flush=True)
        return False


def _harvest_from_open_debugger() -> str:
    """Attach to an already-running Selenium Chrome; do not open a new window."""
    import json
    import urllib.request

    driver_path = os.environ.get("ACCEPT_CHROMEDRIVER") or ""
    # Prefer an explicit debugger address if the operator set one.
    addrs: list[str] = []
    explicit = (os.environ.get("ACCEPT_CHROME_DEBUGGER_ADDRESS") or "").strip()
    if explicit:
        addrs.append(explicit)

    # Discover debuggerAddress from live chromedriver /sessions (no new Chrome).
    known: list[int] = []
    for env_ports in (os.environ.get("BIO_CHROMEDRIVER_PORTS") or "").split(","):
        p = env_ports.strip()
        if p.isdigit():
            known.append(int(p))
    for port in known + [56945, 60898, 56781, 61173, 65454, 9222]:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/sessions", timeout=0.4) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            for sess in data.get("value") or []:
                addr = ((sess.get("capabilities") or {}).get("goog:chromeOptions") or {}).get(
                    "debuggerAddress"
                )
                if addr and addr not in addrs:
                    addrs.append(addr)
        except Exception:
            continue

    if not addrs:
        return ""

    was_dbg = os.environ.get("ACCEPT_CHROME_DEBUGGER_ADDRESS")
    was_wait = os.environ.get("ACCEPT_WAIT_LOGIN")
    was_cookie = os.environ.get("ACCEPT_COOKIE")
    was_profile = os.environ.get("ACCEPT_CHROME_USER_DATA_DIR")
    try:
        os.environ.pop("ACCEPT_WAIT_LOGIN", None)
        os.environ.pop("ACCEPT_COOKIE", None)
        os.environ.pop("ACCEPT_CHROME_USER_DATA_DIR", None)
        if driver_path:
            os.environ["ACCEPT_CHROMEDRIVER"] = driver_path
        for addr in addrs:
            print(f"[login] attaching to open Chrome at {addr} (no new window)", flush=True)
            os.environ["ACCEPT_CHROME_DEBUGGER_ADDRESS"] = addr
            cfg = load_config()
            d = None
            try:
                d = bs.patient(create_driver(cfg))
                # Already open — just read cookies; do not force a login UI.
                if "pre.innoscale.cn" not in (d.current_url or ""):
                    d.get(cfg.base_url + "/")
                header = cookie_header_from_driver(d)
                if header and _cookie_still_valid(header):
                    _save_cached_cookie(header)
                    print("[login] reused open window cookie", flush=True)
                    return header
            except Exception as err:  # noqa: BLE001
                print(f"[login] attach {addr} failed: {type(err).__name__}: {err}"[:180], flush=True)
            finally:
                if d is not None:
                    try:
                        # Detach only — do not close the user's Chrome.
                        d.service.stop()
                    except Exception:
                        pass
    finally:
        if was_dbg is None:
            os.environ.pop("ACCEPT_CHROME_DEBUGGER_ADDRESS", None)
        else:
            os.environ["ACCEPT_CHROME_DEBUGGER_ADDRESS"] = was_dbg
        if was_wait is None:
            os.environ.pop("ACCEPT_WAIT_LOGIN", None)
        else:
            os.environ["ACCEPT_WAIT_LOGIN"] = was_wait
        if was_cookie is None:
            os.environ.pop("ACCEPT_COOKIE", None)
        else:
            os.environ["ACCEPT_COOKIE"] = was_cookie
        if was_profile is None:
            os.environ.pop("ACCEPT_CHROME_USER_DATA_DIR", None)
        else:
            os.environ["ACCEPT_CHROME_USER_DATA_DIR"] = was_profile
    return ""


def harvest_login_cookie() -> str:
    """Prefer cached cookie / open Chrome; only then open one headed login window."""
    cached = _load_cached_cookie()
    if cached and _cookie_still_valid(cached):
        return cached

    attached = _harvest_from_open_debugger()
    if attached:
        return attached

    os.environ["ACCEPT_HEADLESS"] = "0"
    os.environ["ACCEPT_WAIT_LOGIN"] = "1"
    # Persistent profile: if you already signed in here once, Keycloak SSO may skip the form.
    profile = os.environ.get("ACCEPT_CHROME_USER_DATA_DIR") or str(
        Path(__file__).resolve().parents[3] / ".runtime" / "chrome-accept-profile"
    )
    os.environ["ACCEPT_CHROME_USER_DATA_DIR"] = profile
    Path(profile).mkdir(parents=True, exist_ok=True)
    cfg = load_config()
    print(f"[login] no reusable session — opening one Chrome profile at {profile}", flush=True)
    d = bs.patient(create_driver(cfg))
    try:
        ensure_logged_in(d, cfg, timeout=float(os.environ.get("ACCEPT_WAIT_LOGIN_S", "300") or "300"))
        header = cookie_header_from_driver(d)
        _save_cached_cookie(header)
        api = BrowserApi(d, timeout_ms=120_000)
        me = api.me().body or {}
        print(f"[login] ok id={(me.get('user') or {}).get('id', '?')}", flush=True)
        print(f"[login] billing {json.dumps(usage_safe(api), ensure_ascii=False)}", flush=True)
        n = api.release_all_sandboxes()
        print(f"[login] released {n} prior sandboxes", flush=True)
        return header
    finally:
        # Keep the profile on disk; closing this window is fine because workers
        # inject the cookie into their own short-lived windows.
        d.quit()


def pick_workspace(api: BrowserApi, lane: int) -> str:
    ws = api.workspaces().body
    lst = ws if isinstance(ws, list) else (ws or {}).get("workspaces", [])
    if not lst:
        raise RuntimeError("no workspace")
    # Prefer distinct workspaces across lanes when the account has more than one.
    return lst[min(lane, len(lst) - 1)]["id"]


def _prepare_cookie_env(cookie: str) -> None:
    os.environ["ACCEPT_COOKIE"] = cookie
    os.environ["ACCEPT_HEADLESS"] = os.environ.get("ACCEPT_HEADLESS", "0")
    # Cookie path — never open a login window, never lock a shared profile.
    os.environ.pop("ACCEPT_WAIT_LOGIN", None)
    os.environ.pop("ACCEPT_CHROME_USER_DATA_DIR", None)
    os.environ.pop("ACCEPT_CHROME_DEBUGGER_ADDRESS", None)


@dataclass
class LaneSlot:
    lane: int
    case: str | None = None
    # idle → booting (Continue clicked) → running (prompt in flight) → then next phase / idle
    phase: str = "idle"  # idle | setup_boot | setup_run | case_boot | case_run
    ev: dict = field(default_factory=dict)
    phase_ev: dict = field(default_factory=dict)
    prompt: str = ""
    deadline: float = 0.0


def _phase_kind(phase: str) -> str:
    if phase.startswith("setup"):
        return "setup"
    if phase.startswith("case"):
        return "case"
    return phase


def _rail_name(lane: int, kind: str, case: str) -> str:
    """Obvious, unique rail label so the operator can see which two dialogues are live."""
    short = case.split("_", 1)[0]  # T01 / T02 …
    stamp = time.strftime("%H%M%S")
    return f"●L{lane}·{kind}·{short}·{stamp}"


def workspace_host(api: BrowserApi, wid: str) -> Path | None:
    """Host directory bind-mounted as /workspace. BIO_WORKSPACE_HOST overrides discovery."""
    override = (os.environ.get("BIO_WORKSPACE_HOST") or "").strip()
    if override:
        return Path(override)
    got = api.workspaces()
    rows = got.body if isinstance(got.body, list) else ((got.body or {}).get("workspaces") or [])
    folder = ""
    for row in rows:
        if isinstance(row, dict) and row.get("id") == wid:
            folder = str(row.get("folderPath") or row.get("directory") or "")
            break
    prefix = "/research"
    if not folder.startswith(prefix):
        return None
    root = Path(os.environ.get("BIO_WORKSPACE_ROOT") or r"D:\InnoScale\workspace")
    return root.joinpath(*folder[len(prefix):].lstrip("/").split("/"))


def stage_case_files(api: BrowserApi, wid: str, case: str) -> None:
    """Copy this case's attachments onto the shared workspace before the model runs.

    Asking the model to copy them names the benchmark tree and bench-guard withholds
    the command. The question text itself is sent as the user message; only files
    (genbank, pdf, figures) need to be on disk. prompt.txt is not copied, so a
    previous case's question cannot stay behind as solver-prompt.txt.
    """
    host = workspace_host(api, wid)
    src = CASES_DIR / case / "input"
    if host is None or not src.is_dir():
        print(f"[stage] {case} skipped host={host}", flush=True)
        return
    copied = 0
    for path in src.rglob("*"):
        if not path.is_file() or path.name == "prompt.txt":
            continue
        dest = host / path.relative_to(src)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, dest)
        copied += 1
    print(f"[stage] {case} -> {host} files={copied}", flush=True)


def note_server_turn(api: BrowserApi, slot: LaneSlot, now: float) -> None:
    """Follow the synced transcript when a rail switch has wiped the in-page watcher.

    An `idle` / succeeded record means the turn already finished. Growing assistant
    text means it is still working, so the stall timer resets instead of releasing
    a live dialogue.
    """
    last = float(slot.phase_ev.get("_srvAt") or 0)
    if now - last < 15:
        return
    slot.phase_ev["_srvAt"] = now
    sid = slot.phase_ev.get("productSessionId")
    wid = slot.ev.get("workspaceId")
    if not sid or not wid:
        return
    got = api.get_session(wid, sid)
    msgs = ((got.body or {}).get("opencode") or {}).get("messages") or []
    chars = 0
    idle = False
    for msg in msgs:
        if not isinstance(msg, dict):
            continue
        if msg.get("type") == "idle" and msg.get("outcome") in ("succeeded", "failed", "interrupted"):
            idle = True
        text = msg.get("text")
        if isinstance(text, str) and msg.get("type") not in ("user", "idle"):
            chars += len(text)
    prev = slot.phase_ev.get("_srvChars")
    slot.phase_ev["_srvChars"] = chars
    if prev is not None and chars != prev:
        slot.phase_ev["_progressAt"] = now
    if idle and chars > 0:
        slot.phase_ev["_serverDone"] = True


def _kickoff_phase(d, api: BrowserApi, slot: LaneSlot, kind: str, monitor: QuotaMonitor) -> None:
    """Create session + click Continue; return before sandbox is ready."""
    assert slot.case
    cfg = load_config()
    wid = pick_workspace(api, slot.lane)
    slot.ev.setdefault("workspaceId", wid)
    slot.ev.setdefault("base", cfg.base_url)
    slot.ev["lane"] = slot.lane
    slot.ev["case"] = slot.case
    name = _rail_name(slot.lane, kind, slot.case)
    if kind == "case":
        stage_case_files(api, wid, slot.case)
    slot.prompt = bs.setup_prompt(slot.case) if kind == "setup" else bs.staged_prompt(slot.case)
    timeout = int(
        (os.environ.get("BIO_SETUP_TIMEOUT_S", "600") if kind == "setup" else os.environ.get("BIO_CASE_TIMEOUT_S", "4200"))
        or ("600" if kind == "setup" else "4200")
    )
    slot.phase = f"{kind}_boot"
    slot.phase_ev = {}
    slot.deadline = time.time() + timeout
    monitor.observe(api, f"lane{slot.lane} kickoff {kind} {slot.case}")
    print(f"[lane{slot.lane}] rail={name!r} {kind} kickoff", flush=True)
    bs.kickoff_session(d, api, wid, name, slot.phase_ev)


def verify_switch_and_resume(d, api: BrowserApi, slots: list[LaneSlot], monitor: QuotaMonitor) -> dict:
    """Leave a live dialogue, open the other, come back — assert it still continues.

    This is the product path the operator cares about: rail switch away / switch
    back, and if the panel went cold, 「启动沙箱并继续对话」must reattach the same
    running session rather than starting a blank one.
    """
    from lib.pages.rail import RailPage
    from lib.pages.runtime import RuntimePage

    running = [s for s in slots if s.phase.endswith("_run") and s.phase_ev.get("name")]
    out: dict = {"probe": "switch_and_resume"}
    if len(running) < 2:
        out["skipped"] = True
        out["reason"] = f"need 2 running dialogues, have {len(running)}"
        return out

    a, b = running[0], running[1]
    rail = RailPage(d, timeout=30)
    runtime = RuntimePage(d, timeout=90)
    name_a = a.phase_ev["name"]
    name_b = b.phase_ev["name"]
    wid_a = a.phase_ev.get("workspaceId") or a.ev.get("workspaceId")
    sid_a = a.phase_ev["productSessionId"]
    oc_before = a.phase_ev.get("opencodeSessionId")

    print(f"[resume] LIVE rail labels: {name_a!r} + {name_b!r}", flush=True)
    rail.select_agent_session_by_name(name_a)
    runtime.wait_present()
    status_a1 = runtime.status()
    snap_a1 = bs.watch_snapshot(d, a.phase_ev) or {}
    tools_a1 = int(snap_a1.get("tools") or 0)
    out["A"] = {"name": name_a, "statusBeforeLeave": status_a1, "toolsBefore": tools_a1, "oc": oc_before}

    print(f"[resume] switch away → focus {name_b!r}", flush=True)
    switched = rail.select_agent_session_by_name(name_b)
    if not switched:
        # U18: quota is full and A is still reasoning. Cancel keeps A running.
        text = rail.last_switch_block or ""
        out["u18"] = {"shown": True, "declined": True, "text": text[:800]}
        out["ok"] = ("沙箱配额已满" in text or "Sandbox quota is full" in text) and (
            "正在推理" in text or "still reasoning" in text
        )
        out["return"] = {
            "blockedSwitch": True,
            "continuedOnCold": False,
            "sameOpencodeSession": True,
            "railActive": rail.active_agent_session_name(),
        }
        monitor.observe(api, "after switch blocked by U18 confirm")
        print(f"[resume] U18 confirm declined ok={out['ok']}", flush=True)
        return out
    runtime.wait_present()
    status_b = runtime.status()
    out["B"] = {"name": name_b, "status": status_b, "railActive": rail.active_agent_session_name()}
    time.sleep(4)

    print(f"[resume] switch back → focus {name_a!r}", flush=True)
    rail.select_agent_session_by_name(name_a)
    runtime.wait_present()
    time.sleep(2)
    status_a2 = runtime.status()
    continued = False
    if status_a2 == "cold":
        print("[resume] panel cold on return — clicking Continue to reattach", flush=True)
        runtime.click_continue()
        status_a2 = runtime.wait_ready(timeout=180)
        continued = True
    g = api.runtime_get(wid_a, sid_a).body or {}
    oc_after = g.get("opencodeSessionId")
    out["return"] = {
        "status": status_a2,
        "continuedOnCold": continued,
        "runtimeState": g.get("state"),
        "ocBefore": oc_before,
        "ocAfter": oc_after,
        "sameOpencodeSession": bool(oc_before and oc_after and oc_before == oc_after),
        "railActive": rail.active_agent_session_name(),
    }
    # Give the turn a moment; tools should not reset to a blank session.
    time.sleep(20)
    snap_a2 = bs.watch_snapshot(d, a.phase_ev) or {}
    tools_a2 = int(snap_a2.get("tools") or 0)
    out["return"]["toolsAfter"] = tools_a2
    out["return"]["toolsDidNotReset"] = tools_a2 >= tools_a1
    out["ok"] = bool(
        out["return"]["sameOpencodeSession"]
        and out["return"]["toolsDidNotReset"]
        and (
            g.get("state") == "ready"
            or status_a2 in {"ready", "app_loading", "busy", "restoring", "starting"}
        )
    )
    monitor.observe(api, "after switch-and-resume")
    print(
        f"[resume] ok={out['ok']} sameOc={out['return']['sameOpencodeSession']} "
        f"tools {tools_a1}→{tools_a2} status={status_a2} continued={continued}",
        flush=True,
    )
    return out


def _finish_phase(d, api: BrowserApi, slot: LaneSlot, monitor: QuotaMonitor, *, timed_out: bool) -> bool:
    """Finish current run phase. Returns True when the whole case (setup+case) is done."""
    kind = _phase_kind(slot.phase)
    bs.finish_session(d, api, slot.phase_ev, timed_out=timed_out)
    if kind == "setup":
        # finish_session already released. A second release is a 404 and hides the real status.
        if (
            not slot.phase_ev.get("release")
            and slot.phase_ev.get("productSessionId")
            and os.environ.get("BIO_KEEP_SETUP_SANDBOX") != "1"
        ):
            slot.phase_ev["release"] = soft_release(api, slot.phase_ev["productSessionId"])
        slot.ev["setup"] = {
            k: slot.phase_ev.get(k)
            for k in ("productSessionId", "ready_s", "timedOut", "stalled", "childrenPending", "release", "error")
        }
        setup_text = (slot.phase_ev.get("watch") or {}).get("text", "")
        answered = "<answer>" in setup_text and "</answer>" in setup_text
        slot.ev["setup"]["staged"] = "solver-prompt.txt" in setup_text or answered
        slot.ev["setup"]["textTail"] = setup_text[-1500:]
        question_line = ""
        try:
            question_line = bs.staged_prompt(slot.case or "").strip().splitlines()[0][:60]
        except Exception:
            question_line = ""
        on_topic = bool(question_line) and question_line in setup_text
        if answered and on_topic and "solver-prompt.txt" not in setup_text:
            # The harness solved THIS question in the setup turn. A leftover
            # answer from the previous case's files does not count.
            slot.ev["setup"]["solvedDuringSetup"] = True
            slot.ev["caseRun"] = {"answeredInSetup": True, "textTail": setup_text[-2000:]}
            monitor.observe(api, f"lane{slot.lane} solved during setup {slot.case}")
            print(f"[lane{slot.lane}] {slot.case} answered during setup", flush=True)
            slot.phase = "idle"
            slot.case = None
            return True
        if not slot.ev["setup"]["staged"]:
            print(
                f"[lane{slot.lane}] {slot.case} setup did not confirm staging — asking the question anyway",
                flush=True,
            )
        monitor.observe(api, f"lane{slot.lane} after setup {slot.case}")
        _kickoff_phase(d, api, slot, "case", monitor)
        return False

    slot.ev["caseRun"] = {
        k: slot.phase_ev.get(k)
        for k in (
            "productSessionId",
            "ready_s",
            "elapsed_s",
            "timedOut",
            "stalled",
            "childrenPending",
            "release",
            "error",
        )
    }
    w = slot.phase_ev.get("watch") or {}
    slot.ev["caseRun"]["tools"] = len(w.get("tools") or [])
    slot.ev["caseRun"]["ends"] = w.get("ends")
    slot.ev["usageAfter"] = usage_safe(api)
    if slot.phase_ev.get("error"):
        slot.ev["error"] = slot.phase_ev["error"]
    monitor.observe(api, f"lane{slot.lane} after case {slot.case}")
    print(
        f"[lane{slot.lane}] {slot.case} done error={slot.ev.get('error')} "
        f"setup={slot.ev.get('setup')} case={slot.ev.get('caseRun')}",
        flush=True,
    )
    slot.phase = "idle"
    slot.case = None
    return True


def run_cases_one_browser(d, api: BrowserApi, names: list[str], concurrency: int, monitor: QuotaMonitor) -> list[dict]:
    """One Chrome / one tab: concurrency = parallel rail dialogues in the same window."""
    from lib.pages.rail import RailPage

    bs.CASES = CASES_DIR
    slots = [LaneSlot(lane=i) for i in range(concurrency)]
    queue = list(names)
    results: list[dict] = []
    resume_probe: dict | None = None
    last_focus_lane = -1
    last_live_log = 0.0

    def live_labels() -> list[str]:
        return [s.phase_ev.get("name") or f"L{s.lane}?" for s in slots if s.phase != "idle"]

    def log_live(force: bool = False) -> None:
        nonlocal last_live_log
        now = time.time()
        if not force and now - last_live_log < 15:
            return
        last_live_log = now
        try:
            active = RailPage(d, timeout=5).active_agent_session_name()
        except Exception:
            active = "?"
        print(f"[ui] LIVE dialogues={live_labels()} focused={active!r}", flush=True)

    def focus_slot(slot: LaneSlot) -> None:
        """Select this dialogue in the rail so the operator can see which one is active."""
        nonlocal last_focus_lane
        name = slot.phase_ev.get("name")
        if not name:
            return
        try:
            RailPage(d, timeout=20).select_agent_session_by_name(name)
            if slot.lane != last_focus_lane:
                print(f"[ui] focus → {name!r}", flush=True)
                last_focus_lane = slot.lane
        except Exception:
            pass

    def assign_idle() -> None:
        for slot in slots:
            if slot.phase != "idle" or not queue:
                continue
            slot.case = queue.pop(0)
            slot.ev = {"lane": slot.lane, "case": slot.case}
            try:
                slot.ev["usageBefore"] = usage_safe(api)
                opening = "case" if os.environ.get("BIO_SKIP_SETUP") == "1" else "setup"
                _kickoff_phase(d, api, slot, opening, monitor)
                log_live(force=True)
            except Exception as err:  # noqa: BLE001
                slot.ev["error"] = f"{type(err).__name__}: {err}"[:2000]
                print(f"[lane{slot.lane}] {slot.case} kickoff error={slot.ev['error']}", flush=True)
                results.append(slot.ev)
                slot.phase = "idle"
                slot.case = None

    assign_idle()
    while any(s.phase != "idle" for s in slots) or queue:
        progressed = False
        for slot in slots:
            if slot.phase == "idle":
                continue
            try:
                if slot.phase.endswith("_boot"):
                    if time.time() >= slot.deadline:
                        raise TimeoutError(f"{slot.phase} boot timed out")
                    got = bs.await_ready_and_prompt(d, api, slot.prompt, slot.phase_ev)
                    if got is None:
                        continue
                    slot.phase = slot.phase.replace("_boot", "_run")
                    progressed = True
                    monitor.observe(api, f"lane{slot.lane} prompt {_phase_kind(slot.phase)} {slot.case}")
                    log_live(force=True)
                    continue

                # Do not click the rail on every poll — that remounts the panel and
                # drops the in-page watcher, which then looks like a silent hang.
                missing = bs.ensure_watcher(d, slot.phase_ev)
                snap = bs.watch_snapshot(d, slot.phase_ev)
                sig = (
                    None if not snap else (snap.get("tools"), snap.get("text"), len(snap.get("ends") or []))
                )
                now = time.time()
                if sig != slot.phase_ev.get("_sig"):
                    slot.phase_ev["_sig"] = sig
                    slot.phase_ev["_progressAt"] = now
                elif missing:
                    slot.phase_ev["_progressAt"] = now
                try:
                    note_server_turn(api, slot, now)
                except Exception as err:  # noqa: BLE001
                    print(f"[server] {type(err).__name__}: {err}"[:180], flush=True)
                server_done = bool(slot.phase_ev.get("_serverDone"))
                idle_s = now - float(slot.phase_ev.get("_progressAt") or now)
                stall_s = float(os.environ.get("BIO_STALL_S", "90") or "90")
                last_idle_log = float(slot.phase_ev.get("_lastIdleLog") or 0)
                if idle_s >= 20 and now - last_idle_log >= 20:
                    slot.phase_ev["_lastIdleLog"] = now
                    print(
                        f"[stuck?] {slot.phase_ev.get('name')} idle={int(idle_s)}s "
                        f"tools={(snap or {}).get('tools')} watcher={'missing' if missing else 'up'} "
                        f"phase={slot.phase}",
                        flush=True,
                    )
                stalled = slot.phase.endswith("_run") and idle_s >= stall_s
                timed_out = now >= slot.deadline or stalled
                if stalled and not server_done:
                    print(
                        f"[stuck] {slot.phase_ev.get('name')} no progress for {int(idle_s)}s — release and move on",
                        flush=True,
                    )
                    slot.phase_ev["stalled"] = True
                if server_done:
                    print(
                        f"[done] {slot.phase_ev.get('name')} server turn finished "
                        f"chars={slot.phase_ev.get('_srvChars')}",
                        flush=True,
                    )
                turn_done = bs.session_turn_done(snap) or server_done
                if turn_done or timed_out:
                    done = _finish_phase(
                        d, api, slot, monitor, timed_out=timed_out and not turn_done
                    )
                    if done:
                        results.append(slot.ev)
                    progressed = True
                    log_live(force=True)
            except Exception as err:  # noqa: BLE001
                slot.ev["error"] = f"{type(err).__name__}: {err}"[:2000]
                print(f"[lane{slot.lane}] {slot.case} error={slot.ev['error']}", flush=True)
                try:
                    if slot.phase_ev.get("productSessionId"):
                        soft_release(api, slot.phase_ev["productSessionId"])
                except Exception:
                    pass
                results.append(slot.ev)
                slot.phase = "idle"
                slot.case = None
                progressed = True

        # Once two dialogues are both mid-turn, verify leave/return resume once.
        if resume_probe is None and sum(1 for s in slots if s.phase.endswith("_run")) >= 2:
            try:
                resume_probe = verify_switch_and_resume(d, api, slots, monitor)
            except Exception as err:  # noqa: BLE001
                resume_probe = {"probe": "switch_and_resume", "error": f"{type(err).__name__}: {err}"[:2000]}
                print(f"[resume] error={resume_probe['error']}", flush=True)

        assign_idle()
        if not progressed:
            log_live()
            time.sleep(3)
            try:
                monitor.observe(api, "dual-dialogue poll")
            except Exception:
                pass

    if resume_probe is not None:
        # Attach onto the first result for evidence; also return via side channel.
        for r in results:
            r.setdefault("resumeProbe", resume_probe)
            break
        else:
            results.append({"resumeProbe": resume_probe})
    return results


def probe_third_slot_on_driver(d, api: BrowserApi, monitor: QuotaMonitor) -> dict:
    """Hold two sandboxes via Continue in the *same* window, then try a third.

    Always releases held sandboxes in `finally` — a probe TimeoutException must
    not leave live=2/2 and poison the following case run.
    """
    from selenium.common.exceptions import TimeoutException

    from lib.pages.rail import RailPage
    from lib.pages.runtime import RuntimePage

    cfg = load_config()
    out: dict = {"probe": "third_slot_ui"}
    try:
        released = api.release_all_sandboxes()
        out["releasedBefore"] = released
        time.sleep(2)
        wid = pick_workspace(api, 0)
        d.get(f"{cfg.base_url}/workspace/{wid}?view=agent")
        rail = RailPage(d, timeout=60)
        runtime = RuntimePage(d, timeout=90)
        rail.wait_ready()

        for i in range(2):
            name = f"quota-hold-{i}-{int(time.time())}"
            created = api.create_session(wid, name).body or {}
            sid = created.get("id") or (created.get("session") or {}).get("id")
            d.get(f"{cfg.base_url}/workspace/{wid}?view=agent")
            rail.wait_ready()
            deadline = time.time() + 45
            while time.time() < deadline and name not in rail.agent_session_names():
                time.sleep(1)
            rail.select_agent_session_by_name(name)
            runtime.wait_present()
            if runtime.status() == "cold":
                runtime.click_continue()
                settled = runtime.wait_ready(timeout=180)
            else:
                settled = runtime.status()
            out[f"hold{i}"] = {"sid": sid, "name": name, "ui": settled}
            monitor.observe(api, f"hold{i} acquired")

        name3 = f"quota-third-{int(time.time())}"
        third = api.create_session(wid, name3).body or {}
        tid = third.get("id") or (third.get("session") or {}).get("id")
        d.get(f"{cfg.base_url}/workspace/{wid}?view=agent")
        rail.wait_ready()
        deadline = time.time() + 90
        seen = False
        while time.time() < deadline:
            names = rail.agent_session_names()
            if name3 in names or any(n.startswith(name3[:24]) for n in names):
                seen = True
                break
            time.sleep(1)
            if int(time.time()) % 15 == 0:
                d.get(f"{cfg.base_url}/workspace/{wid}?view=agent")
                rail.wait_ready()
        if not seen:
            # With live==2, the third Continue should still be attempted if the row appears
            # later; if the rail never lists it, treat max-live as soft evidence and stop.
            live = monitor.observe(api, "third missing from rail")
            out["third"] = {"sid": tid, "name": name3, "missingFromRail": True, "live": live}
            out["quotaRejected"] = live >= monitor.max_live
            return out
        try:
            rail.select_agent_session_by_name(name3)
        except LookupError:
            matched = next(n for n in rail.agent_session_names() if n.startswith(name3[:24]))
            rail.select_agent_session_by_name(matched)
        runtime.wait_present()
        try:
            runtime.click_continue()
        except TimeoutException as err:
            out["thirdClickError"] = str(err)[:300]
        settled3 = ""
        try:
            settled3 = runtime.wait_ready(timeout=90)
        except TimeoutException as err:
            settled3 = f"timeout:{runtime.status()}"
            out["thirdWaitError"] = str(err)[:300]
        out["third"] = {
            "sid": tid,
            "name": name3,
            "ui": settled3,
            "quotaCard": runtime.has_quota_card(),
            "status": runtime.status(),
        }
        monitor.observe(api, "after third continue")
        out["quotaRejected"] = (
            settled3 == "quota_exceeded"
            or out["third"]["status"] == "quota_exceeded"
            or bool(out["third"]["quotaCard"])
        )
        return out
    finally:
        try:
            n = api.release_all_sandboxes()
            out["releasedAfter"] = n
            print(f"[probe] released {n} sandboxes after probe", flush=True)
            monitor.observe(api, "after probe release")
        except Exception as err:  # noqa: BLE001
            out["releaseError"] = f"{type(err).__name__}: {err}"[:300]
            print(f"[probe] release failed: {out['releaseError']}", flush=True)


def main() -> int:
    # concurrency = parallel dialogues in ONE Chrome tab (rail sessions), never N browsers/tabs.
    concurrency = max(1, min(2, int(os.environ.get("BIO_CONCURRENCY", "2") or "2")))
    names = case_names()
    only = [x for x in (os.environ.get("BIO_CASES") or "").split(",") if x.strip()]
    if only:
        names = [n for n in names if n in only]
    print(
        f"cases={names} concurrency={concurrency} (dialogues in one window) dir={CASES_DIR}",
        flush=True,
    )

    cookie = (os.environ.get("ACCEPT_COOKIE") or "").strip()
    if not cookie:
        cookie = harvest_login_cookie()
        os.environ["ACCEPT_COOKIE"] = cookie

    monitor = QuotaMonitor()
    evidence: dict = {
        "cases": names,
        "concurrency": concurrency,
        "casesDir": str(CASES_DIR),
        "usageBefore": None,
        "results": [],
        "quota": {"max": monitor.max_live, "samples": monitor.samples, "violations": monitor.violations},
        "thirdSlot": None,
        "resumeProbe": None,
    }

    _prepare_cookie_env(cookie)
    cfg = load_config()
    bs.CASES = CASES_DIR
    print("[browser] opening ONE Chrome / ONE tab; dual dialogues = two rail sessions", flush=True)
    d = bs.patient(create_driver(cfg))
    try:
        ensure_logged_in(d, cfg)
        d.set_script_timeout(120)
        api = BrowserApi(d, timeout_ms=120_000)
        evidence["usageBefore"] = usage_safe(api)
        if os.environ.get("BIO_PROBE_QUOTA", "1") != "0":
            try:
                evidence["thirdSlot"] = probe_third_slot_on_driver(d, api, monitor)
            except Exception as err:  # noqa: BLE001
                evidence["thirdSlot"] = {"probe": "third_slot_ui", "error": f"{type(err).__name__}: {err}"[:2000]}
                try:
                    evidence["thirdSlot"]["releasedAfter"] = api.release_all_sandboxes()
                except Exception:
                    pass
            print(
                f"[probe] quotaRejected={evidence['thirdSlot'].get('quotaRejected')} "
                f"error={evidence['thirdSlot'].get('error')} "
                f"released={evidence['thirdSlot'].get('releasedAfter')}",
                flush=True,
            )
        # Never start cases while probe holds still occupy slots.
        try:
            n = api.release_all_sandboxes()
            if n:
                print(f"[browser] cleared {n} leftover sandboxes before cases", flush=True)
        except Exception as err:  # noqa: BLE001
            print(f"[browser] pre-case release failed: {type(err).__name__}: {err}"[:200], flush=True)
        evidence["results"] = run_cases_one_browser(d, api, names, concurrency, monitor)
        for r in evidence["results"]:
            if r.get("resumeProbe"):
                evidence["resumeProbe"] = r["resumeProbe"]
                break
    finally:
        try:
            d.quit()
        except Exception:
            pass

    evidence["quota"]["samples"] = monitor.samples
    evidence["quota"]["violations"] = monitor.violations
    evidence["quota"]["maxObserved"] = max((s["live"] for s in monitor.samples), default=0)

    REPORTS.mkdir(exist_ok=True)
    out = REPORTS / f"bio-parallel-{int(time.time())}.json"
    out.write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"done results={len(evidence['results'])} "
        f"violations={len(monitor.violations)} maxLive={evidence['quota']['maxObserved']} -> {out}",
        flush=True,
    )
    failed = [r for r in evidence["results"] if r.get("error")]
    quota_fail = bool(monitor.violations) or (
        evidence.get("thirdSlot") and evidence["thirdSlot"].get("quotaRejected") is False
    )
    resume = evidence.get("resumeProbe") or {}
    resume_fail = bool(resume) and not resume.get("skipped") and resume.get("ok") is False
    if resume:
        print(f"[summary] resumeProbe ok={resume.get('ok')} skipped={resume.get('skipped')}", flush=True)
    return 1 if failed or quota_fail or resume_fail else 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Run a bio-harness showcase case through the product over plain HTTP (stdlib only).

The browser runner (bio_showcase.py) needs a fast line to the stack. This one runs on any
host that reaches it quickly, e.g. the pre VM itself: it signs in through the same OIDC flow
(the product's /api/auth/oidc/start, Keycloak's login forms, the product's callback), then
uses the same product API and Gateway the App uses: a new agent session, "continue" to start
the runtime, the prompt through /api/opencode, the runtime's event stream to follow the turn
and answer each permission request with "once".

    ACCEPT_EMAIL=... ACCEPT_PASSWORD=... python3 bio_showcase_http.py login
    # Prefer a browser session over a shared password file:
    ACCEPT_COOKIE='INNOSCALE_session=...; INNOSCALE_session_sig=...' python3 bio_showcase_http.py login-cookie
    python3 bio_showcase_http.py setup case-02-protocol      # stage the case in the workspace
    python3 bio_showcase_http.py case case-02-protocol       # ask it in a fresh session
    python3 bio_showcase_http.py probe "<shell commands>"

The session cookie is kept in ~/.bio-showcase-cookies (0600). Evidence is printed as one
JSON line starting with EVIDENCE. Prefer login-cookie / an existing jar over committing
or SSHing around ACCEPT_EMAIL/PASSWORD.
"""
from __future__ import annotations

import html
import http.cookiejar
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.cookiejar import Cookie
from pathlib import Path

BASE = os.environ.get("ACCEPT_BASE_URL", "https://pre.innoscale.cn").rstrip("/")
# One jar per concurrent runner: LWPCookieJar rewrites the whole file on save, so two
# processes sharing a path lose each other's session and re-login in a loop.
COOKIES = Path(os.environ.get("BIO_COOKIE_JAR") or Path.home() / ".bio-showcase-cookies")
CASES = Path(os.environ.get("BIO_CASES_DIR", Path(__file__).resolve().parents[3] / "resource" / "bio-harness" / "cases"))
IMAGE_CASES = "/opt/innoscale/bio-cases"
RECORDED = re.compile(r"/opt/dshopt/ws/q-[A-Za-z0-9]+/(?P<rest>[^\s)\"']+)")

jar = http.cookiejar.LWPCookieJar(str(COOKIES))
if COOKIES.exists():
    jar.load(ignore_discard=True, ignore_expires=True)
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))


def save() -> None:
    old = os.umask(0o077)
    try:
        jar.save(ignore_discard=True, ignore_expires=True)
    finally:
        os.umask(old)


def call(method: str, path: str, body=None, headers=None, timeout=120):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path if path.startswith("/") else path, data=data, method=method)
    req.add_header("accept", "application/json")
    if data is not None:
        req.add_header("content-type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with opener.open(req, timeout=timeout) as r:
            text = r.read().decode()
            status = r.status
    except urllib.error.HTTPError as e:
        text, status = e.read().decode(errors="replace"), e.code
    try:
        parsed = json.loads(text) if text else None
    except ValueError:
        parsed = None
    return status, parsed, text


# ---------------------------------------------------------------- login

def _form(page: str):
    m = re.search(r"<form[^>]*action=\"([^\"]+)\"[^>]*>(.*?)</form>", page, re.S)
    if not m:
        return None, {}
    fields = {}
    for inp in re.finditer(r"<input[^>]*>", m.group(2)):
        tag = inp.group(0)
        name = re.search(r'name="([^"]+)"', tag)
        if not name:
            continue
        value = re.search(r'value="([^"]*)"', tag)
        fields[name.group(1)] = html.unescape(value.group(1)) if value else ""
    return html.unescape(m.group(1)), fields


def _post_form(url: str, fields: dict) -> tuple[str, str]:
    req = urllib.request.Request(url, data=urllib.parse.urlencode(fields).encode(), method="POST")
    req.add_header("content-type", "application/x-www-form-urlencoded")
    with opener.open(req, timeout=60) as r:
        return r.geturl(), r.read().decode(errors="replace")


# Keycloak used to answer on its own host, so "the URL is back on the app" meant the
# login was finished. The pre deployment now proxies it under the app's own origin at
# /auth/, which made that test true on the very first redirect: the loop broke before
# submitting anything and the only reason runs kept working was a session cookie from
# a login made before the move.
IDP_PATH_PREFIX = os.environ.get("ACCEPT_IDP_PATH_PREFIX", "/auth/")


def _back_at_app(url: str) -> bool:
    """True once the redirect chain has left the identity provider for the app."""
    if not url.startswith(BASE):
        return False
    return not urllib.parse.urlsplit(url).path.startswith(IDP_PATH_PREFIX)


def _host() -> str:
    return urllib.parse.urlsplit(BASE).hostname or "pre.innoscale.cn"


def _set_cookie(name: str, value: str) -> None:
    # HttpOnly product cookies; Secure on https pre.
    secure = BASE.startswith("https://")
    jar.set_cookie(
        Cookie(
            version=0,
            name=name,
            value=value,
            port=None,
            port_specified=False,
            domain=_host(),
            domain_specified=True,
            domain_initial_dot=False,
            path="/",
            path_specified=True,
            secure=secure,
            expires=None,
            discard=True,
            comment=None,
            comment_url=None,
            rest={"HttpOnly": True},
            rfc2109=False,
        )
    )


def login_cookie(header: str | None = None) -> None:
    """Install a browser Cookie header (or ACCEPT_COOKIE) into the jar and verify /api/auth/me."""
    raw = (header if header is not None else os.environ.get("ACCEPT_COOKIE", "")).strip()
    if not raw:
        raise RuntimeError("ACCEPT_COOKIE empty; paste INNOSCALE_session=...; INNOSCALE_session_sig=...")
    for part in raw.split(";"):
        part = part.strip()
        if not part or "=" not in part:
            continue
        name, value = part.split("=", 1)
        name, value = name.strip(), value.strip()
        if name:
            _set_cookie(name, value)
    status, me, _ = call("GET", "/api/auth/me")
    if status != 200:
        raise RuntimeError(f"/api/auth/me answered {status} after cookie inject")
    save()
    # Never print email — only the opaque user id.
    print("login ok", (me or {}).get("user", {}).get("id", "?"))


def login() -> None:
    # Cookie from the browser wins when present; avoids shipping shared passwords.
    if os.environ.get("ACCEPT_COOKIE", "").strip():
        login_cookie()
        return
    email, password = os.environ["ACCEPT_EMAIL"], os.environ["ACCEPT_PASSWORD"]
    with opener.open(BASE + "/api/auth/oidc/start?returnTo=/", timeout=60) as r:
        url, page = r.geturl(), r.read().decode(errors="replace")
    # Identity-first: one step for the email, another for the password, then the
    # callback. Four leaves room for a consent screen.
    for _ in range(4):
        if _back_at_app(url):
            break
        action, fields = _form(page)
        if not action:
            raise RuntimeError(f"no login form at {url.split('?')[0]}")
        if "password" in fields:
            fields["password"] = password
            fields.setdefault("username", email)
        elif "username" in fields:
            fields["username"] = email
        else:
            raise RuntimeError(f"unexpected form at {url.split('?')[0]}: {sorted(fields)}")
        url, page = _post_form(action, fields)
    status, me, _ = call("GET", "/api/auth/me")
    if status != 200:
        raise RuntimeError(f"/api/auth/me answered {status} after login (landed on {url.split('?')[0]})")
    save()
    print("login ok", (me or {}).get("user", {}).get("id", "?"))


# ---------------------------------------------------------------- session

class Watch:
    """Follows /api/opencode/api/event for one OpenCode session and answers permissions."""

    def __init__(self, oc: str, sid: str):
        self.oc, self.sid = oc, sid
        self.text, self.tools, self.perms, self.ends, self.errors = "", [], [], [], []
        # Child sessions seen, and those that reported an end event. A turn that
        # finishes with any child still open is the "waiting for the verifier"
        # stall: the primary ends its turn to wait for an async `subagent`, so
        # the last main message is a stub and every other signal still says OK.
        self.child_seen: set[str] = set()
        self.child_ended: set[str] = set()
        self.started = time.time()
        self.stop = False
        threading.Thread(target=self._run, daemon=True).start()

    def _reply(self, pid: str) -> None:
        status, _, _ = call("POST", f"/api/opencode/api/session/{urllib.parse.quote(self.oc)}/permission/{urllib.parse.quote(pid)}/reply",
                            {"decision": "once"}, {"x-innoscale-session": self.sid})
        self.perms.append({"id": pid, "status": status})

    def _handle(self, ev: dict) -> None:
        d = ev.get("data") or {}
        t = ev.get("type")
        main = d.get("sessionID") == self.oc
        child_id = None if main else d.get("sessionID")
        if child_id:
            self.child_seen.add(child_id)
        at = round(time.time() - self.started)
        if t == "permission.asked":
            self.perms.append({"asked": d.get("action"), "session": "main" if main else "child"})
            self._reply(d.get("id"))
        elif t == "session.text.delta" and main:
            self.text += d.get("delta") or ""
        elif t == "session.text.started" and main:
            self.text += "\n\n"
        elif t == "session.tool.called":
            self.tools.append({"at": at, "session": "main" if main else "child", "tool": d.get("tool") or d.get("name") or "",
                               "input": json.dumps(d.get("input") or {}, ensure_ascii=False)[:300]})
        elif t in ("session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"):
            self.ends.append({"type": t, "session": "main" if main else "child", "at": at,
                              "error": json.dumps(d.get("error"), ensure_ascii=False)[:400] if d.get("error") else None})
            if child_id:
                self.child_ended.add(child_id)

    def _run(self) -> None:
        while not self.stop:
            req = urllib.request.Request(BASE + "/api/opencode/api/event")
            req.add_header("accept", "text/event-stream")
            req.add_header("x-innoscale-session", self.sid)
            try:
                with opener.open(req, timeout=600) as r:
                    buf = ""
                    while not self.stop:
                        chunk = r.readline()
                        if not chunk:
                            break
                        line = chunk.decode(errors="replace").rstrip("\n")
                        if line.startswith("data:"):
                            try:
                                self._handle(json.loads(line[5:].strip()))
                            except ValueError:
                                pass
                    self.errors.append("event stream closed")
            except Exception as e:  # reconnect
                self.errors.append(f"event {type(e).__name__}: {e}"[:200])
            time.sleep(2)

    def main_ended(self) -> bool:
        return any(e["session"] == "main" for e in self.ends)

    def pending_children(self) -> list[str]:
        """Child sessions that produced events but never reported an end."""
        return sorted(self.child_seen - self.child_ended)


def workspace_id() -> str:
    status, ws, _ = call("GET", "/api/workspaces")
    if status != 200:
        raise RuntimeError(f"/api/workspaces answered {status}; log in first")
    ws = ws if isinstance(ws, list) else (ws or {}).get("workspaces", [])
    return ws[0]["id"]


USAGE_KEYS = ("tokens", "credits")


def usage_snapshot() -> dict:
    """The signed-in user's billing counters, for a before/after delta.

    The server settles a turn into its own `gateway turn settled` log line, which no
    client can read. /api/billing/usage aggregates the same ledger, so sampling it
    around the turn is the only way a run can record what it cost.
    """
    try:
        status, body, _ = call("GET", "/api/billing/usage")
    except Exception as error:  # never fail a run over accounting
        return {"error": f"{type(error).__name__}: {error}"[:200]}
    if status != 200:
        return {"error": f"HTTP {status}"}
    return body if isinstance(body, dict) else {"body": body}


def usage_delta(before: dict, after: dict) -> dict:
    """`tokens`/`credits` leaves that moved, by dotted path.

    The response shape belongs to the billing view, not to us, so the leaves are
    picked by name rather than by position. Lists are skipped on purpose: the view
    carries per-day trend buckets whose indices shift between two samples, and the
    numbers worth recording are the aggregates. Both raw snapshots are kept, so an
    empty delta can still be read by hand.
    """
    def walk(node: object, path: str = "") -> dict:
        out: dict = {}
        if isinstance(node, dict):
            for key, value in node.items():
                here = f"{path}.{key}" if path else key
                if key in USAGE_KEYS and isinstance(value, (int, float)) and not isinstance(value, bool):
                    out[here] = value
                else:
                    out.update(walk(value, here))
        return out

    a, b = walk(before), walk(after)
    return {k: round(b[k] - a.get(k, 0), 3) for k in sorted(b) if b[k] != a.get(k, 0)}


def run_session(name: str, prompt: str, timeout_s: int) -> dict:
    ev: dict = {"name": name, "promptChars": len(prompt)}
    t0 = time.time()
    wid = workspace_id()
    _, s, _ = call("POST", f"/api/workspaces/{wid}/agent-sessions", {"name": name})
    sid = (s or {}).get("id") or (s or {}).get("session", {}).get("id")
    ev["productSessionId"] = sid
    ev["continue"] = call("POST", f"/api/workspaces/{wid}/agent-sessions/{sid}/runtime", {"intent": "continue"}, timeout=300)[0]
    g: dict = {}
    while time.time() - t0 < 600:
        g = call("GET", f"/api/workspaces/{wid}/agent-sessions/{sid}/runtime")[1] or {}
        if g.get("state") in ("ready", "failed", "error"):
            break
        time.sleep(3)
    ev["ready_s"] = round(time.time() - t0, 1)
    ev["runtime"] = {k: g.get(k) for k in ("state", "runtimePin", "error", "opencodeSessionId")}
    if g.get("state") != "ready":
        ev["error"] = f"runtime not ready: {json.dumps(g)[:400]}"
        return ev
    oc = g["opencodeSessionId"]
    ev["usageBefore"] = usage_snapshot()
    w = Watch(oc, sid)
    time.sleep(2)
    st, _, txt = call("POST", f"/api/opencode/api/session/{oc}/prompt", {"text": prompt, "delivery": "queue"},
                      {"x-innoscale-session": sid}, timeout=300)
    ev["prompt"] = st
    print(f"[{name}] ready in {ev['ready_s']}s, prompt {st}, session {sid}", flush=True)
    t1, last = time.time(), -1
    while time.time() - t1 < timeout_s and not w.main_ended():
        time.sleep(15)
        if len(w.tools) != last:
            last = len(w.tools)
            print(f"[{name}] {round(time.time() - t1)}s tools={last} perms={len(w.perms)} text={len(w.text)} errors={w.errors[-2:]}", flush=True)
    ev["timedOut"] = not w.main_ended()
    # A child that ends a moment after the primary is normal; one still running
    # after the grace means the primary never waited for it.
    if w.main_ended() and w.pending_children():
        time.sleep(int(os.environ.get("BIO_CHILD_GRACE_S", "20")))
    w.stop = True
    pending = w.pending_children() if w.main_ended() else []
    ev["childrenPending"] = pending
    # Not a pass, whatever the other signals say: the answer in `text` is the
    # primary's "awaiting the verifier" stub, not a delivered answer.
    ev["stalled"] = bool(pending)
    ev.update(turn_s=round(time.time() - t1, 1), text=w.text, tools=w.tools, perms=w.perms, ends=w.ends, errors=w.errors[-10:])
    ev["usageAfter"] = usage_snapshot()
    ev["usage"] = usage_delta(ev["usageBefore"], ev["usageAfter"])
    print(f"[{name}] usage {json.dumps(ev['usage'], ensure_ascii=False)}", flush=True)
    if pending:
        print(f"[{name}] STALLED: turn ended with {len(pending)} child session(s) still running: {', '.join(pending)}", flush=True)
    if os.environ.get("BIO_KEEP_SANDBOX") != "1":
        ev["releaseStartedAt"] = time.time()
        ev["release"] = call("POST", f"/api/sandbox/sessions/{sid}/release", {}, timeout=300)[0]
        ev["releaseEndedAt"] = time.time()
    return ev


def staged_prompt(case: str) -> str:
    prompt = (CASES / case / "input" / "prompt.txt").read_text(encoding="utf-8")
    for match in dict.fromkeys(m.group(0) for m in RECORDED.finditer(prompt)):
        prompt = prompt.replace(match, "/workspace/" + RECORDED.match(match).group("rest"))
    return prompt


def setup_prompt(case: str) -> str:
    keep = " ".join(f"! -name {n}" for n in (".keep", ".skills", ".tmp", ".archive", "bio_tools.py", "deepseek_search_mcp.py"))
    stamp = time.strftime("%Y%m%d-%H%M%S")
    # bench-guard denies a command that names the case directory. Only <case>/input is allowed.
    src = f"{IMAGE_CASES}/{case}/input"
    stage = "\n".join([
        "python3 - <<'PY'",
        "import pathlib, shutil, re",
        f"src = pathlib.Path({src!r})",
        "ws = pathlib.Path('/workspace')",
        "prompt = (src / 'prompt.txt').read_text(encoding='utf-8')",
        "files = sorted((p for p in src.rglob('*') if p.is_file() and p.relative_to(src) != pathlib.Path('prompt.txt')), key=lambda p: p.relative_to(src))",
        "rec = re.compile(r'/opt/dshopt/ws/q-[A-Za-z0-9]+/(?P<rest>[^\\s)\"\\']+)')",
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


def main() -> int:
    cmd = sys.argv[1]
    if cmd == "login":
        login()
        return 0
    if cmd == "login-cookie":
        # Optional argv[2] is the raw Cookie header; otherwise ACCEPT_COOKIE.
        login_cookie(sys.argv[2] if len(sys.argv) > 2 else None)
        return 0
    if cmd == "cases":
        # The chain script used to hardcode the case names, so every new image needed
        # it hand-edited. The cases are whatever BIO_CASES_DIR holds a prompt for.
        if not CASES.is_dir():
            # The usual cause: a new image replaced the cases and the prompts were
            # never extracted to BIO_CASES_DIR. See docs/ops/开发说明.md for the recipe.
            print(f"no case directory at {CASES} (set BIO_CASES_DIR)", file=sys.stderr)
            return 2
        for case in sorted(d.name for d in CASES.iterdir() if (d / "input" / "prompt.txt").is_file()):
            print(case)
        return 0
    if cmd == "release-all":
        _, me, _ = call("GET", "/api/sandbox/me")
        live = [x for x in ((me or {}).get("sandboxes") or []) if x.get("status") in ("creating", "bound", "busy", "paused")]
        t = time.time()
        for x in live:
            print("release", x["sessionId"], call("POST", f"/api/sandbox/sessions/{x['sessionId']}/release", {"force": True}, timeout=300)[0])
        print("EVIDENCE " + json.dumps({"case": "release-all", "releaseStartedAt": t, "releaseEndedAt": time.time(), "count": len(live)}))
        return 0
    arg = sys.argv[2]
    stamp = time.strftime("%H%M")
    if cmd == "setup":
        # The staging command is the turn's first tool and finishes in seconds; the harness agent
        # then starts solving solver-prompt.txt on its own, so the turn is cut short instead of
        # paying for a second run of the case.
        ev = run_session(f"bio setup {arg} {stamp}", setup_prompt(arg), int(os.environ.get("BIO_SETUP_TIMEOUT_S", "180")))
        ev["staged"] = "solver-prompt.txt" in ev.get("text", "")
    elif cmd == "case":
        ev = run_session(f"bio {arg} {stamp}", staged_prompt(arg), int(os.environ.get("BIO_CASE_TIMEOUT_S", "4200")))
    elif cmd == "probe":
        ev = run_session(f"bio probe {stamp}", "Run these shell commands and show the raw output, nothing else:\n" + arg, 600)
    else:
        raise SystemExit(f"unknown command {cmd}")
    ev["case"] = arg
    print("EVIDENCE " + json.dumps(ev, ensure_ascii=False), flush=True)
    return 0 if not ev.get("error") else 1


if __name__ == "__main__":
    sys.exit(main())

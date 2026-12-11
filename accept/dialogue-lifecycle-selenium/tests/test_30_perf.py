"""§4 性能采样：在真实栈上按回合记录，只记录不判红（文档 §4「不设硬门槛」）。

每回合：新建会话 → 冷 continue 到 ready（P2）→ 已绑定时再 continue + 首条轻量 Gateway 读（P1）
→ 已绑定轻量读 10 次（P3）→ 经 Gateway 发一条 prompt（热受理）
→ 普通 release（含 checkpoint，P4）→ 再 continue（含 restore 的冷 ensure，P5）
→ 强制 release。最后测一次「两台占满后第三台 429」（P6）。

另两条单独的用例：P7 在沙箱里用 shell 工具打满 CPU，同时采应用机（本机）CPU；
P8 全部回收后等一个回收窗口，测试账号的活跃沙箱和 AGS 运行实例都应为 0。

「轻量命令」：浏览器经 Gateway 的读请求（`GET /api/opencode/api/session/:id`）。
Gateway 拒绝 `/api/shell`，产品里没有绕过模型直接 exec 的路径。

  python -m pytest tests/test_30_perf.py -m perf          # ACCEPT_PERF_ROUNDS，默认 5
"""

from __future__ import annotations

import json
import logging
import os
import statistics
import time
from pathlib import Path

import pytest

from conftest import record
from lib.api_client import BrowserApi
from tests.test_20_gates import active_for, continue_ready, my_sandboxes, new_session

log = logging.getLogger("accept.perf")

pytestmark = [pytest.mark.perf, pytest.mark.requires_auth]

ROUNDS = int(os.environ.get("ACCEPT_PERF_ROUNDS", "5"))


def _summary(samples: list[float]) -> dict:
    if not samples:
        return {"n": 0}
    ordered = sorted(samples)
    pick = lambda q: ordered[min(len(ordered) - 1, round(q * (len(ordered) - 1)))]  # noqa: E731
    return {
        "n": len(ordered),
        "meanMs": round(statistics.mean(ordered)),
        "p50Ms": round(pick(0.5)),
        "p95Ms": round(pick(0.95)),
        "minMs": round(ordered[0]),
        "maxMs": round(ordered[-1]),
    }


def timed_gateway_get(api: BrowserApi, path: str, product_session_id: str) -> tuple[int, float]:
    js = """
    const [path, sid] = arguments; const callback = arguments[arguments.length - 1];
    const t0 = performance.now();
    fetch(path, { credentials: "same-origin", headers: { accept: "application/json", "x-innoscale-session": sid } })
      .then(async (r) => { await r.text(); callback([r.status, performance.now() - t0]); })
      .catch(() => callback([0, performance.now() - t0]));
    """
    status, ms = api.driver.execute_async_script(js, path, product_session_id)
    return int(status), float(ms)


def test_perf_lifecycle_samples(api: BrowserApi, workspace_id: str, evidence: dict):
    api.release_all_sandboxes()
    rows: list[dict] = []
    for i in range(1, ROUNDS + 1):
        row: dict = {"round": i}
        try:
            sid = new_session(api, workspace_id, f"perf-{i}")
            ready = continue_ready(api, workspace_id, sid)
            row["coldContinueMs"] = ready["_ms"]
            # P1: the session is bound; continue again, then the first light command.
            hot = api.runtime_continue(workspace_id, sid)
            status, first_ms = timed_gateway_get(api, f"/api/opencode/api/session/{ready['opencodeSessionId']}", sid)
            row["hotContinueStatus"], row["firstCommandStatus"] = hot.status, status
            row["P1Ms"] = round(hot.ms + first_ms)
            # P3: light reads on the bound sandbox.
            row["P3Ms"] = []
            for _ in range(10):
                status, ms = timed_gateway_get(api, f"/api/opencode/api/session/{ready['opencodeSessionId']}", sid)
                if status == 200:
                    row["P3Ms"].append(round(ms))
            prompt = api.gateway_prompt(sid, ready["opencodeSessionId"], "Reply with exactly: perf-ok")
            row["promptStatus"], row["promptAcceptMs"] = prompt.status, prompt.ms
            time.sleep(20)  # let the turn finish so release exports a real transcript
            started = time.monotonic()
            released = api.release(sid)
            row["releaseStatus"] = released.status
            row["releaseMs"] = round((time.monotonic() - started) * 1000)
            restored = continue_ready(api, workspace_id, sid)
            row["restoreContinueMs"] = restored["_ms"]
            api.release(sid, force=True)
        except AssertionError as exc:  # record and keep sampling; perf never fails the run
            row["error"] = str(exc)[:300]
            api.release_all_sandboxes()
        log.info("perf round %s: %s", i, row)
        rows.append(row)

    # P6: two live sandboxes, then a third continue is refused quickly.
    p6: dict = {}
    try:
        a, b, c = (new_session(api, workspace_id, f"perf-p6-{k}") for k in "abc")
        continue_ready(api, workspace_id, a)
        continue_ready(api, workspace_id, b)
        third = api.runtime_continue(workspace_id, c)
        p6 = {"status": third.status, "ms": third.ms}
    except AssertionError as exc:
        p6 = {"error": str(exc)[:300]}
    finally:
        api.release_all_sandboxes()

    ok = lambda key: [r[key] for r in rows if isinstance(r.get(key), (int, float))]  # noqa: E731
    p3 = [ms for r in rows for ms in r.get("P3Ms", [])]
    summary = {
        "rounds": ROUNDS,
        "P1_hotBindingToFirstCommand": _summary(ok("P1Ms")),
        "P3_boundLightCommand": _summary(p3),
        "P2_coldContinueToReady": _summary(ok("coldContinueMs")),
        "hotPromptAccept": _summary(ok("promptAcceptMs")),
        "P4_releaseWithCheckpoint": _summary(ok("releaseMs")),
        "P5_coldContinueWithRestore": _summary(ok("restoreContinueMs")),
        "P6_thirdSession429": p6,
        "errors": [r for r in rows if "error" in r],
    }
    record(evidence, "perf rounds", rows=rows)
    record(evidence, "perf summary", **summary)
    out = Path(__file__).resolve().parents[1] / "reports" / f"perf-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps({"summary": summary, "rows": rows}, ensure_ascii=False, indent=2), encoding="utf-8")
    log.info("perf summary: %s", json.dumps(summary, ensure_ascii=False))


def _host_cpu() -> tuple[int, int]:
    fields = [int(x) for x in open("/proc/stat").readline().split()[1:]]
    idle = fields[3] + fields[4]
    return sum(fields), idle


def _host_busy_pct(seconds: float) -> float:
    total0, idle0 = _host_cpu()
    time.sleep(seconds)
    total1, idle1 = _host_cpu()
    return round(100.0 * (1 - (idle1 - idle0) / max(1, total1 - total0)), 1)


def test_P7_sandbox_cpu_saturation_does_not_load_the_app_host(driver, api: BrowserApi, workspace_id: str, rail, runtime, evidence: dict):
    """The app host is this machine: the control plane, gateway and browser all run here."""
    import threading

    from lib.pages.probe_app import ProbeApp

    api.release_all_sandboxes()
    rail.create_agent_session()
    runtime.wait_cold()
    sid = api.sessions(workspace_id).body["activeSessionId"]
    runtime.click_continue()
    assert runtime.wait_ready(timeout=150) in ("ready", "app_loading")
    app = ProbeApp(driver)
    app.wait_mounted()
    baseline = _host_busy_pct(30)
    during: list[float] = []
    sampler = threading.Thread(target=lambda: [during.append(_host_busy_pct(10)) for _ in range(4)])
    sampler.start()
    # The load is started through the sandbox's own process API (envd), not through the model: the
    # model may refuse a command whose only purpose is to saturate every core. It runs inside the
    # sandbox either way, which is all P7 is about.
    from lib.cloud import sandbox_exec, sandbox_rows_for_session

    ref = next(r["provider_ref"] for r in sandbox_rows_for_session(sid) if r["status"] in ("bound", "busy"))
    load = ("head -1 /proc/stat; for i in $(seq $(nproc)); do timeout 30 sh -c 'while :; do :; done' & done; "
            "wait; head -1 /proc/stat; nproc")
    code, out = sandbox_exec(ref, load, timeout=90)
    sampler.join()
    stats = [[int(x) for x in line.split()[1:]] for line in out.splitlines() if line.startswith("cpu ")]
    sandbox_busy = None
    if len(stats) == 2:
        total = sum(stats[1]) - sum(stats[0])
        idle = (stats[1][3] + stats[1][4]) - (stats[0][3] + stats[0][4])
        sandbox_busy = round(100.0 * (1 - idle / max(1, total)), 1)
    record(evidence, "P7", sandboxBusyPct=sandbox_busy, sandboxCpus=out.strip().splitlines()[-1:] if out else None,
           baselineHostBusyPct=baseline, duringHostBusyPct=during, exitCode=code)
    log.info("P7 sandbox busy %% %s; host busy %% baseline %s during %s", sandbox_busy, baseline, during)
    assert code == 0, f"the load must have run in the sandbox (exit {code})"
    assert sandbox_busy is not None and sandbox_busy >= 80, f"the sandbox CPU must really be saturated ({sandbox_busy}%)"
    api.release(sid, force=True)


def test_P8_after_the_recycle_window_nothing_stays_active(api: BrowserApi, workspace_id: str, evidence: dict):
    from lib.cloud import ags_all_instances, stack_env

    tool = stack_env().get("SANDBOX_AGS_TOOL_NAME")
    api.release_all_sandboxes()
    started = time.monotonic()
    deadline = started + 120
    live, running = [], []
    while time.monotonic() < deadline:
        live = [b for b in my_sandboxes(api) if b.get("status") in ("creating", "bound", "busy")]
        running = [i["InstanceId"] for i in ags_all_instances()
                   if i.get("Status") in ("RUNNING", "STARTING") and (i.get("ToolName") in (None, tool))]
        if not live and not running:
            break
        time.sleep(10)
    seconds = round(time.monotonic() - started, 1)
    record(evidence, "P8", secondsToZero=seconds, liveSandboxes=live, runningInstances=running)
    log.info("P8 zero after %ss (live %s, running %s)", seconds, len(live), len(running))

"""§4 性能采样：在真实栈上按回合记录，只记录不判红（文档 §4「不设硬门槛」）。

每回合：新建会话 → 冷 continue 到 ready（P2）→ 经 Gateway 发一条 prompt（热受理）
→ 普通 release（含 checkpoint，P4）→ 再 continue（含 restore 的冷 ensure，P5）
→ 强制 release。最后测一次「两台占满后第三台 429」（P6）。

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
from tests.test_20_gates import continue_ready, new_session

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


def test_perf_lifecycle_samples(api: BrowserApi, workspace_id: str, evidence: dict):
    api.release_all_sandboxes()
    rows: list[dict] = []
    for i in range(1, ROUNDS + 1):
        row: dict = {"round": i}
        try:
            sid = new_session(api, workspace_id, f"perf-{i}")
            ready = continue_ready(api, workspace_id, sid)
            row["coldContinueMs"] = ready["_ms"]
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
    summary = {
        "rounds": ROUNDS,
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

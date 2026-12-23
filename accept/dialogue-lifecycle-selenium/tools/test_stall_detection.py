"""The "waiting for the verifier" stall must not read as a pass.

OpenCode 2.4.3 runs `subagent` asynchronously: the primary ends its turn to wait
for the child and is woken later. A single-turn runner takes the first
`session.execution.succeeded` as the end of the run, so it captures the
primary's "awaiting the verifier" stub as the answer — while `exit`, `timedOut`,
`errors` and `perms` all still say the run was fine. The only signal that tells
the two apart is whether a child session was still open when the turn ended.

Needs no stack: it drives Watch._handle with recorded event shapes.
"""
import importlib.util
import sys
import time
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location("bio_showcase_http", Path(__file__).with_name("bio_showcase_http.py"))
bsh = importlib.util.module_from_spec(_spec)
sys.modules["bio_showcase_http"] = bsh
_spec.loader.exec_module(bsh)

END = "session.execution.succeeded"
FAILED = "session.execution.failed"


def watch(oc: str = "ses_main"):
    """A Watch without __init__, so no event-stream thread starts."""
    w = object.__new__(bsh.Watch)
    w.oc, w.sid = oc, "sid"
    w.text, w.tools, w.perms, w.ends, w.errors = "", [], [], [], []
    w.child_seen, w.child_ended = set(), set()
    w.started = time.time()
    w.stop = True
    return w


def ev(kind: str, session: str, **extra) -> dict:
    return {"type": kind, "data": {"sessionID": session, **extra}}


def test_turn_ending_with_a_child_still_running_is_reported():
    w = watch()
    w._handle(ev("session.tool.called", "ses_child1", tool="bash"))
    w._handle(ev(END, "ses_main"))

    assert w.main_ended() is True
    assert w.pending_children() == ["ses_child1"]


def test_child_before_primary_is_the_healthy_shape():
    w = watch()
    w._handle(ev("session.tool.called", "ses_child1", tool="bash"))
    w._handle(ev(END, "ses_child1"))
    w._handle(ev(END, "ses_main"))

    assert w.pending_children() == []


def test_a_turn_that_never_spawned_a_child_is_clean():
    w = watch()
    w._handle(ev("session.tool.called", "ses_main", tool="bash"))
    w._handle(ev(END, "ses_main"))

    assert w.pending_children() == []


def test_only_the_children_that_never_came_back_are_reported():
    w = watch()
    for child in ("ses_c1", "ses_c2"):
        w._handle(ev("session.tool.called", child, tool="bash"))
    w._handle(ev(END, "ses_c1"))
    w._handle(ev(END, "ses_main"))

    assert w.pending_children() == ["ses_c2"]


@pytest.mark.parametrize("kind", [FAILED, "session.execution.interrupted"])
def test_a_child_that_failed_still_counts_as_ended(kind):
    w = watch()
    w._handle(ev("session.tool.called", "ses_c1", tool="bash"))
    w._handle(ev(kind, "ses_c1", error={"message": "boom"}))
    w._handle(ev(END, "ses_main"))

    assert w.pending_children() == []


# The selenium runner collects the same events in injected JS and reduces them in
# `_mark_stall`. Two implementations of one check means one of them can rot, so
# both are held to the same shapes.
_bs_spec = importlib.util.spec_from_file_location("bio_showcase", Path(__file__).with_name("bio_showcase.py"))
bio_showcase = importlib.util.module_from_spec(_bs_spec)
sys.modules["bio_showcase"] = bio_showcase
_bs_spec.loader.exec_module(bio_showcase)


def watched(child_seen, child_ended, main_ended=True):
    ends = [{"session": "child", "type": END} for _ in child_ended]
    if main_ended:
        ends.append({"session": "main", "type": END})
    return {"name": "t", "watch": {"ends": ends, "childSeen": child_seen, "childEnded": child_ended}}


def test_selenium_runner_flags_the_same_stall():
    ev = watched(["ses_c1"], [])
    bio_showcase._mark_stall(ev)
    assert ev["stalled"] is True
    assert ev["childrenPending"] == ["ses_c1"]


def test_selenium_runner_passes_the_healthy_shape():
    ev = watched(["ses_c1"], ["ses_c1"])
    bio_showcase._mark_stall(ev)
    assert ev["stalled"] is False
    assert ev["childrenPending"] == []


def test_selenium_runner_judges_nothing_before_the_turn_ends():
    ev = watched(["ses_c1"], [], main_ended=False)
    bio_showcase._mark_stall(ev)
    assert "stalled" not in ev

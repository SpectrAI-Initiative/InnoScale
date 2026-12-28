"""Reading a run's own record back.

Both gotchas here cost a throwaway parser each: the record is the last line of a file
whose earlier lines are progress output, and it is prefixed with `EVIDENCE `.
"""

import importlib.util
import json
import pathlib

import pytest

spec = importlib.util.spec_from_file_location("bs", pathlib.Path(__file__).with_name("bio_summarize.py"))
bs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bs)

RECORD = {"case": "T01", "turn_s": 480.0, "tools": [{"session": "main"}, {"session": "ses_child"}],
          "ends": [{"type": "session.execution.succeeded", "session": "child", "at": 470},
                   {"type": "session.execution.succeeded", "session": "main", "at": 480}],
          "stalled": False, "timedOut": False, "errors": []}


def write(tmp_path: pathlib.Path, body: str) -> pathlib.Path:
    path = tmp_path / "T01.case.json"
    path.write_text(body, encoding="utf-8")
    return path


def test_finds_the_record_after_progress_lines(tmp_path):
    body = "[bio T01] ready in 7.6s\n[bio T01] 15s tools=2\nEVIDENCE " + json.dumps(RECORD)
    assert bs.evidence(write(tmp_path, body))["turn_s"] == 480.0


def test_reads_a_bare_record_too(tmp_path):
    assert bs.evidence(write(tmp_path, json.dumps(RECORD)))["case"] == "T01"


def test_an_unfinished_run_is_named_not_silently_skipped(tmp_path):
    """A case killed by its timeout leaves progress lines and no record."""
    with pytest.raises(ValueError, match="no evidence line"):
        bs.evidence(write(tmp_path, "[bio T01] ready in 7.6s\n[bio T01] 15s tools=2\n"))


def test_a_traceback_is_not_mistaken_for_a_record(tmp_path):
    body = 'Traceback (most recent call last):\n  File "x", line 1\nRuntimeError: /api/auth/me answered 401\n'
    with pytest.raises(ValueError):
        bs.evidence(write(tmp_path, body))


def test_duration_comes_from_turn_s(tmp_path):
    """`elapsedS` has never existed; reading it reports every case as 0s."""
    assert "480s" in bs.describe("T01", RECORD)[0]
    # Reading a key the record does not carry is what produced a table of zeroes.
    assert "0s" in bs.describe("T01", dict(RECORD, turn_s=None, elapsedS=480.0))[0].split("tools")[0].replace("480", "")


def test_a_stalled_case_is_called_out(tmp_path):
    ev = dict(RECORD, stalled=True, childrenPending=["ses_aut_1"])
    out = "\n".join(bs.describe("T01", ev))
    assert "children still running" in out and "ses_aut_1" in out


def test_usage_is_shown_when_the_run_recorded_it():
    ev = dict(RECORD, usage={"tokens": 95380, "credits": 4.8})
    assert "95380" in "\n".join(bs.describe("T01", ev))


def test_main_and_child_tool_counts_are_split():
    assert "main 1" in bs.describe("T01", RECORD)[0]

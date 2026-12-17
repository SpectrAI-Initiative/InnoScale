"""What a turn cost, from two /api/billing/usage samples.

The server settles a turn into a log line no client can read, so the run records the
cost by sampling the billing view around the turn. These cover the diff itself; they
need no stack.
"""

import importlib.util
import pathlib

import pytest

spec = importlib.util.spec_from_file_location("bsh", pathlib.Path(__file__).with_name("bio_showcase_http.py"))
bsh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bsh)


def test_picks_up_top_level_aggregates():
    before = {"tokens": 1000, "credits": 1.5}
    after = {"tokens": 96_380, "credits": 4.8}
    assert bsh.usage_delta(before, after) == {"tokens": 95_380, "credits": 3.3}


def test_finds_the_leaves_wherever_the_view_puts_them():
    before = {"period": {"id": "2026-12", "tokens": 10, "credits": 0.5}}
    after = {"period": {"id": "2026-12", "tokens": 1_273_510, "credits": 63.7}}
    assert bsh.usage_delta(before, after) == {"period.tokens": 1_273_500, "period.credits": 63.2}


def test_skips_trend_buckets_so_shifting_indices_are_not_reported_as_cost():
    """The view carries per-day buckets; their indices move between two samples."""
    before = {"tokens": 5, "trend": [{"day": "12-15", "tokens": 5}]}
    after = {"tokens": 7, "trend": [{"day": "12-16", "tokens": 2}, {"day": "12-15", "tokens": 5}]}
    assert bsh.usage_delta(before, after) == {"tokens": 2}


def test_unchanged_leaves_are_left_out():
    snap = {"tokens": 42, "credits": 1.0}
    assert bsh.usage_delta(snap, dict(snap)) == {}


def test_a_leaf_absent_before_counts_from_zero():
    assert bsh.usage_delta({}, {"nested": {"tokens": 12}}) == {"nested.tokens": 12}


def test_booleans_are_not_counted_as_numbers():
    """`True` is an int in Python; a flag named `credits` must not read as 1."""
    assert bsh.usage_delta({"credits": False}, {"credits": True}) == {}


@pytest.mark.parametrize("snapshot", [{"error": "HTTP 401"}, {"error": "URLError: timed out"}])
def test_a_failed_sample_reports_no_cost_instead_of_a_wrong_one(snapshot):
    assert bsh.usage_delta(snapshot, {"error": "HTTP 401"}) == {}
    assert bsh.usage_delta({"tokens": 10}, snapshot) == {}


def test_a_failed_sample_never_raises():
    """Accounting must not be able to fail a run."""
    assert bsh.usage_delta({}, {}) == {}

"""The controlled preprocessor never changes the production rejection rule."""
from pathlib import Path
import sys
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from prepare_sites import prepare_sites

CONTEXT = ("EPSG:32654", "m", "same campaign", "point")
ROWS = [(x, y, v, *CONTEXT) for x, y, v in [(0, 0, 1), (1, 0, 4), (0, 1, 5), (0, 0, 3)]]


def test_exact_groups_and_dispersion():
    with pytest.raises(ValueError, match="Duplicate"):
        prepare_sites(ROWS)
    result = prepare_sites(ROWS, duplicate_policy="mean")
    assert result == prepare_sites(reversed(ROWS), duplicate_policy="mean")
    sites, audit = result
    assert sites[0] == (0, 0, 2)
    assert audit["duplicate_rows"] == audit["groups"][0]["population_sd"] == 1
    assert audit["groups"][0]["count"] == 2


def test_missing_before_duplicates():
    sites, audit = prepare_sites(ROWS[:3] + [(0, 0, v, *CONTEXT) for v in [None, -99, float("nan")]],
                                 missing_policy="exclude", sentinels=[-99])
    assert audit["excluded"] == len(sites) == 3 and audit["duplicate_rows"] == 0


def test_reject_mismatch_nonfinite_and_overflow():
    for row in [(1, 0, 2, *CONTEXT[:3], "area"), (float("nan"), 0, 2, *CONTEXT), (1, 0, 1e200, *CONTEXT)]:
        with pytest.raises(ValueError):
            prepare_sites(ROWS + [row], duplicate_policy="mean")
    with pytest.raises(ValueError, match="budget"):
        prepare_sites(ROWS * 2049, duplicate_policy="mean")

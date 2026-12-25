"""Tests for the advisory concept-sheet metrics (T-0109, 13-asset-pipeline.md §6.9).

Every image is made in-process. The assertions are about direction (a good
sheet scores higher than a bad one), never about a pass mark: these numbers
inform the concept reviewer and must not turn into a gate.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
from concept_review_metrics import format_report, main, measure_sheet
from PIL import Image

SCRIPT = Path(__file__).resolve().parents[1] / "concept_review_metrics.py"
SIZE = 640


def _grey(values: np.ndarray) -> Image.Image:
    return Image.fromarray(np.clip(values, 0, 255).astype(np.uint8)).convert("RGB")


def _blocks(low: int, high: int, cell: int = 80) -> Image.Image:
    """Large flat blocks: shapes that survive the downscale."""
    y, x = np.mgrid[0:SIZE, 0:SIZE] // cell
    return _grey(np.where((x + y) % 2 == 0, low, high))


def _fine_noise() -> Image.Image:
    """Full-range per-pixel detail that the downscale averages away."""
    return _grey(np.random.default_rng(109).integers(0, 256, (SIZE, SIZE)))


def _haze() -> Image.Image:
    """A smooth narrow mid-value gradient."""
    return _grey(np.tile(np.linspace(110, 145, SIZE), (SIZE, 1)))


def test_bold_blocks_are_more_squint_legible_than_haze():
    assert measure_sheet(_blocks(20, 230)).edge_density > measure_sheet(_haze()).edge_density


def test_fine_detail_does_not_count_as_legible():
    # At full size noise has far more edges than the blocks do.
    assert measure_sheet(_fine_noise()).edge_density < measure_sheet(_blocks(20, 230)).edge_density


def test_edge_density_falls_as_block_contrast_disappears():
    assert measure_sheet(_blocks(127, 129)).edge_density == 0.0


def test_value_spread_is_wide_for_separated_values_and_narrow_for_haze():
    good, bad = measure_sheet(_blocks(20, 230)), measure_sheet(_haze())
    assert good.value_spread > 0.75
    assert bad.value_spread < 0.2
    assert bad.mid_band_share == 1.0
    assert good.mid_band_share == 0.0


def test_coverage_rises_with_the_number_of_occupied_values():
    ramp = _grey(np.tile(np.linspace(0, 255, SIZE), (SIZE, 1)))
    assert measure_sheet(ramp).value_coverage > measure_sheet(_blocks(20, 230)).value_coverage


def test_hue_without_value_difference_does_not_count_as_spread():
    pixels = np.zeros((SIZE, SIZE, 3), dtype=np.uint8)
    pixels[:, : SIZE // 2] = (200, 60, 60)
    pixels[:, SIZE // 2 :] = (40, 130, 85)  # near-equal luma, different hue
    assert measure_sheet(Image.fromarray(pixels)).value_spread < 0.05


def test_histogram_shares_sum_to_one():
    assert sum(measure_sheet(_fine_noise()).value_histogram) == pytest.approx(1.0)


def test_transparent_sheet_is_refused_rather_than_measured_wrongly():
    with pytest.raises(ValueError, match="transparent"):
        measure_sheet(Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0)))


def test_tiny_sheet_is_refused():
    with pytest.raises(ValueError, match="too small"):
        measure_sheet(Image.new("RGB", (8, 8)))


def test_report_has_both_numbers_and_no_verdict():
    text = format_report("sheet.png", measure_sheet(_haze()))
    assert "Edge density" in text and "Value spread" in text and "advisory" in text.lower()
    assert not any(word in text.lower() for word in ("pass", "fail", "reject"))


@pytest.mark.parametrize("sheet", [_haze, lambda: _blocks(20, 230)])
def test_cli_exits_zero_for_good_and_bad_sheets(tmp_path, sheet):
    path = tmp_path / "sheet.png"
    sheet().save(path)
    run = subprocess.run([sys.executable, str(SCRIPT), str(path)], capture_output=True, text=True)
    assert run.returncode == 0, run.stderr
    assert "Edge density" in run.stdout


def test_cli_json_is_machine_readable(tmp_path, capsys):
    path = tmp_path / "sheet.png"
    _haze().save(path)
    assert main([str(path), "--json"]) == 0
    assert set(json.loads(capsys.readouterr().out)[str(path)]) >= {"edge_density", "value_spread"}


def test_cli_reports_an_unreadable_file_and_still_measures_the_rest(tmp_path, capsys):
    good = tmp_path / "sheet.png"
    _haze().save(good)
    assert main([str(tmp_path / "missing.png"), str(good)]) == 2
    out = capsys.readouterr()
    assert "missing.png" in out.err and "Edge density" in out.out

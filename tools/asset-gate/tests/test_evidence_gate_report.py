"""`character-gate-report --evidence`: RGBA idle renders kept under docs/assets/evidence."""

from __future__ import annotations

import hashlib
import json

import numpy as np
import pytest
from PIL import Image

from asset_gate.cli import main

CELL = 8


def _render(tmp_path, *, shift: int = 0, mode: str = "RGBA"):
    """Three 8px frames of a 6x6 block; frame 1 grows by one pixel column."""
    arr = np.zeros((CELL, CELL * 3, 4), dtype=np.uint8)
    for frame, width in enumerate((5, 6, 5)):
        x = frame * CELL + 1
        arr[1:7, x : x + width] = (40 + shift, 90, 60, 255)
    arr[0, 0] = (255, 0, 0, 0)  # colour hidden under zero alpha must not count
    path = tmp_path / "idle.png"
    Image.fromarray(arr, mode="RGBA").convert(mode).save(path)
    return path


def _run(tmp_path, path, **overrides):
    sidecar = {
        "motion_class": "idle",
        "arm_c_benchmark": [0.072, 0.112],
        "beats_arm_c_benchmark": True,
        "frame_delta_range": [0.0, 6 / 36],
        "sheet_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        **overrides,
    }
    prov = tmp_path / "idle.provenance.json"
    prov.write_text(json.dumps(sidecar))
    out = tmp_path / "report.json"
    out.unlink(missing_ok=True)
    argv = ["character-gate-report", str(path), "--provenance", str(prov), "--cols", "3"]
    argv += ["--rows", "1", "--cell-px", str(CELL), "--out", str(out)]
    return argv, out


def test_matching_render_passes_and_is_marked_evidence_only(tmp_path):
    argv, out = _run(tmp_path, _render(tmp_path))
    assert main([*argv, "--evidence"]) == 0
    report = json.loads(out.read_text())
    assert report["evidence_only"] is True
    assert report["silhouette_delta_range"] == [0.0, pytest.approx(6 / 36)]
    assert report["pixel_delta_summary"]["counts"] == [6, 6, 0]


def test_default_mode_still_rejects_rgba(tmp_path):
    argv, _ = _run(tmp_path, _render(tmp_path))
    with pytest.raises(ValueError, match="mode 'P'"):
        main(argv)


def test_sidecar_for_another_file_fails(tmp_path):
    argv, _ = _run(tmp_path, _render(tmp_path), sheet_sha256="0" * 64)
    assert main([*argv, "--evidence"]) == 1


def test_wrong_recorded_range_fails(tmp_path):
    argv, _ = _run(tmp_path, _render(tmp_path), frame_delta_range=[0.0, 0.05])
    assert main([*argv, "--evidence"]) == 1


def test_missing_range_fails(tmp_path):
    argv, _ = _run(tmp_path, _render(tmp_path), frame_delta_range=None)
    assert main([*argv, "--evidence"]) == 1


@pytest.mark.parametrize("motion_class", ["locomotion", "transition", "loop", None])
def test_non_idle_is_refused(tmp_path, motion_class):
    argv, _ = _run(tmp_path, _render(tmp_path), motion_class=motion_class)
    with pytest.raises(ValueError, match="'idle' only"):
        main([*argv, "--evidence"])


def test_non_rgba_input_is_refused(tmp_path):
    argv, _ = _run(tmp_path, _render(tmp_path, mode="RGB"))
    with pytest.raises(ValueError, match="RGBA"):
        main([*argv, "--evidence"])

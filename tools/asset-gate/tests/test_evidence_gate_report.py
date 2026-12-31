"""`character-gate-report --evidence`: RGBA idle renders kept under docs/assets/evidence (T-0535).

Evidence only: the report never shows that a sheet can ship. Every limit is the
unchanged one; only the image mode accepted (RGBA, idle) differs.
"""

from __future__ import annotations

import hashlib
import json
import os

import numpy as np
import pytest
from PIL import Image

from asset_gate.cli import main

CELL = 8


def _render(tmp_path, *, widths=(5, 6, 5), mode="RGBA", name="idle.png", hidden=(255, 0, 0)):
    """Frames of a block 6 rows tall; each frame's width is `widths[i]`."""
    arr = np.zeros((CELL, CELL * len(widths), 4), dtype=np.uint8)
    for frame, width in enumerate(widths):
        x = frame * CELL
        arr[1:7, x : x + width] = (40, 90, 60, 255)
    arr[0, 0] = (*hidden, 0)  # colour hidden under zero alpha must not count
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(arr, mode="RGBA").convert(mode).save(path)
    return path


def _measured(path, cols=3):
    arr = np.array(Image.open(path).convert("RGBA"))[..., 3] > 0
    frames = [arr[:, i * CELL : (i + 1) * CELL] for i in range(cols)]
    ratios = []
    for i in range(cols):
        a, b = frames[i], frames[(i + 1) % cols]
        ratios.append((a ^ b).sum() / (a | b).sum())
    return [min(ratios), max(ratios)]


def _run(tmp_path, path, *, drop=(), extra=(), **overrides):
    sidecar = {
        "motion_class": "idle",
        "arm_c_benchmark": [0.072, 0.112],
        "beats_arm_c_benchmark": True,
        "frame_delta_range": _measured(path),
        "sheet_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        **overrides,
    }
    for key in drop:
        del sidecar[key]
    prov = tmp_path / "idle.provenance.json"
    prov.write_text(json.dumps(sidecar))
    out = tmp_path / "report.json"
    out.unlink(missing_ok=True)
    argv = ["character-gate-report", str(path), "--provenance", str(prov), "--cols", "3"]
    argv += ["--rows", "1", "--cell-px", str(CELL), "--out", str(out), *extra]
    return argv, out


def test_matching_render_passes_and_is_marked_evidence_only(tmp_path):
    argv, out = _run(tmp_path, _render(tmp_path))
    assert main([*argv, "--evidence"]) == 0
    report = json.loads(out.read_text())
    assert report["evidence_only"] is True
    assert report["silhouette_delta_range"] == [0.0, pytest.approx(6 / 36)]
    assert report["pixel_delta_summary"]["counts"] == [6, 6, 0]


def test_alpha_one_pixel_counts_as_figure(tmp_path):
    path = _render(tmp_path)
    arr = np.array(Image.open(path))
    arr[7, 1] = (10, 10, 10, 1)  # alpha 1 in frame 0 only
    Image.fromarray(arr, mode="RGBA").save(path)
    argv, out = _run(tmp_path, path)
    assert main([*argv, "--evidence"]) == 0
    assert json.loads(out.read_text())["pixel_delta_summary"]["counts"][0] == 7


def test_hidden_colour_under_zero_alpha_is_not_a_change(tmp_path):
    path = _render(tmp_path, widths=(5, 5, 5))
    arr = np.array(Image.open(path))
    arr[0, CELL + 3] = (0, 255, 0, 0)
    arr[0, 2 * CELL + 3] = (0, 0, 255, 0)
    Image.fromarray(arr, mode="RGBA").save(path)
    argv, out = _run(tmp_path, path)
    assert main([*argv, "--evidence"]) == 0
    assert json.loads(out.read_text())["pixel_delta_summary"]["counts"] == [0, 0, 0]


def test_default_mode_still_rejects_rgba(tmp_path):
    argv, _ = _run(tmp_path, _render(tmp_path))
    with pytest.raises(ValueError, match="mode 'P'"):
        main(argv)


@pytest.mark.parametrize("drop", [True, False])
def test_sidecar_sha256_absent_or_wrong_fails(tmp_path, drop):
    path = _render(tmp_path)
    if drop:
        argv, _ = _run(tmp_path, path, drop=("sheet_sha256",))
    else:
        argv, _ = _run(tmp_path, path, sheet_sha256="0" * 64)
    assert main([*argv, "--evidence"]) == 1


@pytest.mark.parametrize(
    "recorded",
    [
        "absent",
        None,
        "text",
        [0.0],
        [0.0, 0.1, 0.2],
        ["a", "b"],
        [True, False],
        [0.2, 0.1],
        [0.0, 0.05],  # high end differs
        [0.01, 6 / 36],  # low end differs
        [1e-8, 6 / 36],  # beyond the 1e-9 tolerance
    ],
)
def test_bad_recorded_range_fails(tmp_path, recorded):
    path = _render(tmp_path)
    if recorded == "absent":
        argv, _ = _run(tmp_path, path, drop=("frame_delta_range",))
    else:
        argv, _ = _run(tmp_path, path, frame_delta_range=recorded)
    assert main([*argv, "--evidence"]) == 1


def test_recorded_range_within_tolerance_passes(tmp_path):
    path = _render(tmp_path)
    lo, hi = _measured(path)
    argv, _ = _run(tmp_path, path, frame_delta_range=[lo + 1e-10, hi - 1e-10])
    assert main([*argv, "--evidence"]) == 0


def test_pair_over_limit_fails_without_tolerance(tmp_path):
    path = _render(tmp_path, widths=(5, 8, 8))  # 0->1 is 18/48 = 0.375
    argv, out = _run(tmp_path, path)
    assert main([*argv, "--evidence"]) == 1
    pairs = json.loads(out.read_text())["frame_pairs"]
    assert [p["within_frame_delta_cap"] for p in pairs] == [False, True, False]


def test_only_the_loop_seam_over_limit_fails(tmp_path):
    path = _render(tmp_path, widths=(5, 6, 8))  # 0.167, 0.25, seam 0.375
    argv, out = _run(tmp_path, path)
    assert main([*argv, "--evidence"]) == 1
    pairs = json.loads(out.read_text())["frame_pairs"]
    assert [p["within_frame_delta_cap"] for p in pairs] == [True, True, False]


def test_sidecar_cannot_hide_an_over_limit_pair(tmp_path):
    path = _render(tmp_path, widths=(5, 8, 8))
    argv, _ = _run(tmp_path, path, frame_delta_range=[0.0, 0.2])
    assert main([*argv, "--evidence"]) == 1


@pytest.mark.parametrize(
    "drop,override",
    [
        (("arm_c_benchmark",), {}),
        (("beats_arm_c_benchmark",), {}),
        ((), {"arm_c_benchmark": [0.2, 0.1]}),
        ((), {"beats_arm_c_benchmark": "yes"}),
    ],
)
def test_failing_arm_c_record_fails(tmp_path, drop, override):
    argv, _ = _run(tmp_path, _render(tmp_path), drop=drop, **override)
    assert main([*argv, "--evidence"]) == 1


@pytest.mark.parametrize("motion_class", ["locomotion", "transition", "loop", "walk", None])
def test_non_idle_is_refused(tmp_path, motion_class):
    argv, _ = _run(tmp_path, _render(tmp_path), motion_class=motion_class)
    with pytest.raises(ValueError, match="'idle' only"):
        main([*argv, "--evidence"])


def test_absent_motion_class_is_refused(tmp_path):
    argv, _ = _run(tmp_path, _render(tmp_path), drop=("motion_class",))
    with pytest.raises(ValueError, match="'idle' only"):
        main([*argv, "--evidence"])


@pytest.mark.parametrize("mode", ["RGB", "P"])
def test_non_rgba_input_is_refused(tmp_path, mode):
    argv, _ = _run(tmp_path, _render(tmp_path, mode=mode))
    with pytest.raises(ValueError, match="RGBA"):
        main([*argv, "--evidence"])


# --- the image must not be a shipped sheet -------------------------------------------


def _in_final(tmp_path):
    return _render(tmp_path / "repo" / "assets" / "final" / "character", name="idle.png")


def _final_args(tmp_path):
    return ["--repo-root", str(tmp_path / "repo")]


def test_absolute_path_in_assets_final_is_refused(tmp_path):
    path = _in_final(tmp_path)
    argv, _ = _run(tmp_path, path, extra=_final_args(tmp_path))
    with pytest.raises(ValueError, match="assets/final"):
        main([*argv, "--evidence"])


def test_relative_path_in_assets_final_is_refused(tmp_path, monkeypatch):
    path = _in_final(tmp_path)
    argv, _ = _run(tmp_path, path, extra=_final_args(tmp_path))
    argv[1] = "idle.png"
    monkeypatch.chdir(path.parent)
    with pytest.raises(ValueError, match="assets/final"):
        main([*argv, "--evidence"])


def test_dotdot_path_into_assets_final_is_refused(tmp_path):
    path = _in_final(tmp_path)
    (tmp_path / "repo" / "docs").mkdir()
    argv, _ = _run(tmp_path, path, extra=_final_args(tmp_path))
    argv[1] = str(tmp_path / "repo" / "docs" / ".." / "assets" / "final" / "character" / "idle.png")
    with pytest.raises(ValueError, match="assets/final"):
        main([*argv, "--evidence"])


def test_symlink_into_assets_final_is_refused(tmp_path):
    path = _in_final(tmp_path)
    link = tmp_path / "repo" / "docs" / "link.png"
    link.parent.mkdir()
    os.symlink(path, link)
    argv, _ = _run(tmp_path, path, extra=_final_args(tmp_path))
    argv[1] = str(link)
    with pytest.raises(ValueError, match="assets/final"):
        main([*argv, "--evidence"])


def test_evidence_outside_assets_final_is_accepted(tmp_path):
    path = _render(tmp_path / "repo" / "docs" / "assets" / "evidence")
    argv, _ = _run(tmp_path, path, extra=_final_args(tmp_path))
    assert main([*argv, "--evidence"]) == 0


# --- the report names the file that was read ------------------------------------------


def test_sheet_name_naming_another_file_is_refused(tmp_path):
    path = _render(tmp_path)
    argv, out = _run(tmp_path, path, extra=["--sheet-name", "assets/final/character/other.png"])
    with pytest.raises(ValueError, match="sheet-name"):
        main([*argv, "--evidence"])
    assert not out.exists()


def test_sheet_name_naming_the_same_file_is_accepted(tmp_path):
    path = _render(tmp_path)
    argv, out = _run(tmp_path, path, extra=["--sheet-name", str(path)])
    assert main([*argv, "--evidence"]) == 0
    assert json.loads(out.read_text())["sheet"] == str(path)


def test_default_report_names_the_image(tmp_path):
    path = _render(tmp_path)
    argv, out = _run(tmp_path, path)
    assert main([*argv, "--evidence"]) == 0
    assert json.loads(out.read_text())["sheet"] == str(path)

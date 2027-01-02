"""`character-gate-report --evidence` input guard (T-0539).

Shipped images are known by their path alone (a folder `assets` directly
followed by `final`, any letter case), and the image file is read once.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from asset_gate.cli import main

CELL = 8


def _render(folder: Path, *, widths=(5, 6, 5), name="idle.png") -> Path:
    arr = np.zeros((CELL, CELL * len(widths), 4), dtype=np.uint8)
    for frame, width in enumerate(widths):
        arr[1:7, frame * CELL : frame * CELL + width] = (40, 90, 60, 255)
    path = folder / name
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(arr, mode="RGBA").save(path)
    return path


def _measured(path, cols=3):
    arr = np.array(Image.open(path).convert("RGBA"))[..., 3] > 0
    frames = [arr[:, i * CELL : (i + 1) * CELL] for i in range(cols)]
    ratios = []
    for i in range(cols):
        a, b = frames[i], frames[(i + 1) % cols]
        ratios.append((a ^ b).sum() / (a | b).sum())
    return [min(ratios), max(ratios)]


def _argv(work: Path, image: Path, *, repo_root: Path | None = None):
    """Sidecar describes `image`'s current content. Report goes to work/report.json."""
    sidecar = {
        "motion_class": "idle",
        "arm_c_benchmark": [0.072, 0.112],
        "beats_arm_c_benchmark": True,
        "frame_delta_range": _measured(image),
        "sheet_sha256": hashlib.sha256(image.read_bytes()).hexdigest(),
    }
    prov = work / "idle.provenance.json"
    prov.write_text(json.dumps(sidecar))
    out = work / "report.json"
    out.unlink(missing_ok=True)
    argv = ["character-gate-report", str(image), "--provenance", str(prov), "--cols", "3"]
    argv += ["--rows", "1", "--cell-px", str(CELL), "--out", str(out), "--evidence"]
    argv += ["--repo-root", str(repo_root or work / "unrelated-root")]
    return argv, out


# --- shipped images are known by their path alone -----------------------------------


@pytest.mark.parametrize("folders", [("assets", "final"), ("assets", "Final"), ("ASSETS", "FINAL")])
def test_assets_final_in_any_case_is_refused_anywhere(tmp_path, folders):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(tmp_path / "elsewhere" / folders[0] / folders[1] / "character")
    argv, out = _argv(work, image)
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert not out.exists()


def test_symlink_from_outside_into_assets_final_is_refused(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(tmp_path / "elsewhere" / "assets" / "final")
    link = work / "link.png"
    os.symlink(image, link)
    argv, out = _argv(work, image)
    argv[1] = str(link)
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert not out.exists()


def test_symlink_in_assets_final_pointing_outside_is_refused(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    real = _render(tmp_path / "outside")
    link = tmp_path / "elsewhere" / "assets" / "final" / "link.png"
    link.parent.mkdir(parents=True)
    os.symlink(real, link)
    argv, out = _argv(work, real)
    argv[1] = str(link)
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert not out.exists()


def test_repo_root_assets_final_is_still_refused(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    repo = tmp_path / "repo"
    image = _render(repo / "assets" / "final")
    argv, out = _argv(work, image, repo_root=repo)
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert not out.exists()


@pytest.mark.parametrize(
    "folder",
    [("docs", "assets", "evidence"), ("assets", "finals"), ("assets", "src", "final")],
)
def test_lookalike_paths_are_accepted(tmp_path, folder):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(tmp_path.joinpath("elsewhere", *folder))
    argv, _ = _argv(work, image)
    assert main(argv) == 0


def test_package_repo_root_constant_is_gone():
    import asset_gate.cli as cli

    assert not hasattr(cli, "_PACKAGE_REPO_ROOT")


# --- one reading -------------------------------------------------------------------


def test_file_is_read_once_and_checksum_and_image_agree(tmp_path, monkeypatch):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(work / "ev", widths=(5, 6, 5))
    argv, out = _argv(work, image)
    first_sha = hashlib.sha256(image.read_bytes()).hexdigest()
    replacement = tmp_path / "replacement.png"
    _render(tmp_path, widths=(5, 8, 8), name="replacement.png")  # a different picture

    real_read = Path.read_bytes
    real_open = Image.open
    reads = []

    def _swap_once():
        if not reads:
            reads.append(1)
            image.write_bytes(real_read(replacement))

    def read_then_replace(self):
        data = real_read(self)
        if self.resolve() == image.resolve():
            _swap_once()
        return data

    def open_then_replace(fp, *a, **kw):
        result = real_open(fp, *a, **kw)
        if isinstance(fp, (str, os.PathLike)) and Path(fp).resolve() == image.resolve():
            _swap_once()
        return result

    monkeypatch.setattr(Path, "read_bytes", read_then_replace)
    monkeypatch.setattr(Image, "open", open_then_replace)
    assert main(argv) == 0  # the first content's measurements match its sidecar
    assert reads == [1]
    report = json.loads(out.read_text())
    assert report["pixel_delta_summary"]["counts"] == [6, 6, 0]
    assert first_sha in json.dumps(report)


# --- edge cases ----------------------------------------------------------------------


def test_missing_file_errors_and_writes_no_report(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(work / "ev")
    argv, out = _argv(work, image)
    argv[1] = str(work / "ev" / "nope.png")
    with pytest.raises(Exception):  # noqa: B017
        main(argv)
    assert not out.exists()


def test_non_image_errors_and_writes_no_report(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(work / "ev")
    argv, out = _argv(work, image)
    junk = work / "ev" / "junk.png"
    junk.write_text("not an image")
    argv[1] = str(junk)
    with pytest.raises(Exception):  # noqa: B017
        main(argv)
    assert not out.exists()

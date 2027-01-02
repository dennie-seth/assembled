"""`character-gate-report --evidence` input guard (T-0539).

Shipped images are known by their path alone (a folder `assets` directly
followed by `final`, any letter case), and the image file is read once.
"""

from __future__ import annotations

import builtins
import hashlib
import io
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


def _watch_image(monkeypatch, image: Path, *, before_open=None, after_open=None, after_read=None):
    """Lists the openings and the reads of `image`, and calls the given functions around
    them.

    Covered: a path whose last part is the image's name, opened with `open()`, `io.open()`,
    `Path.open()`, `Path.read_bytes()` or Pillow's `Image.open()`, and read with `.read()`.
    Not covered: the same file under another name (a link), `os.open()`, and other ways of
    reading such as `readinto()`, `readline()` or `mmap`. The code under test uses none of
    these."""
    log = []
    real_open = io.open

    class Watched(io.BufferedReader):
        def read(self, *args):
            data = super().read(*args)
            log.append("read")
            if after_read:
                after_read()
            return data

    def watched_open(file, mode="r", *args, **kwargs):
        if not isinstance(file, (str, os.PathLike)) or Path(file).name != image.name:
            return real_open(file, mode, *args, **kwargs)
        assert mode == "rb"
        if before_open:
            before_open()
        handle = Watched(io.FileIO(file, "rb"))
        log.append("open")
        if after_open:
            after_open()
        return handle

    monkeypatch.setattr(io, "open", watched_open)
    monkeypatch.setattr(builtins, "open", watched_open)
    return log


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


def test_folder_link_from_outside_into_assets_final_is_refused(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(tmp_path / "elsewhere" / "assets" / "final" / "character")
    os.symlink(image.parent.parent, work / "link")
    argv, out = _argv(work, image)
    argv[1] = str(work / "link" / "character" / image.name)
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert not out.exists()


def test_folder_link_in_assets_final_pointing_outside_is_refused(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    real = _render(tmp_path / "outside" / "character")
    final = tmp_path / "elsewhere" / "assets" / "final"
    final.parent.mkdir(parents=True)
    os.symlink(tmp_path / "outside", final)
    argv, out = _argv(work, real)
    argv[1] = str(final / "character" / real.name)
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert not out.exists()


@pytest.mark.parametrize("linked", ["file", "folder"])
def test_link_that_names_assets_final_only_while_it_is_opened_is_refused(
    tmp_path, monkeypatch, linked
):
    """The link names a harmless render before the opening and after it, and a shipped
    sheet in between. Whenever the path is checked, the file that was read counts."""
    work = tmp_path / "work"
    work.mkdir()
    shipped = _render(tmp_path / "elsewhere" / "assets" / "final")
    harmless = _render(tmp_path / "outside")
    link = work / (shipped.name if linked == "file" else "link")

    def point_to(image):
        link.unlink(missing_ok=True)
        os.symlink(image if linked == "file" else image.parent, link)

    point_to(harmless)
    argv, out = _argv(work, shipped)
    argv[1] = str(link if linked == "file" else link / shipped.name)
    log = _watch_image(
        monkeypatch,
        shipped,
        before_open=lambda: point_to(shipped),
        after_open=lambda: point_to(harmless),
    )
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert "open" in log
    assert not out.exists()


def test_sheet_name_must_name_the_file_that_was_opened(tmp_path, monkeypatch):
    work = tmp_path / "work"
    work.mkdir()
    first, second = _render(tmp_path / "first"), _render(tmp_path / "second")
    link = work / first.name

    def point_to(image):
        link.unlink(missing_ok=True)
        os.symlink(image, link)

    point_to(first)
    argv, out = _argv(work, first)
    argv[1] = str(link)
    _watch_image(
        monkeypatch,
        first,
        before_open=lambda: point_to(second),
        after_open=lambda: point_to(first),
    )
    with pytest.raises(ValueError, match="is not the file read"):
        main([*argv, "--sheet-name", str(first)])
    assert not out.exists()


def test_without_proc_every_image_is_refused(tmp_path, monkeypatch):
    work = tmp_path / "work"
    work.mkdir()
    harmless = _render(tmp_path / "outside")
    real_readlink = os.readlink

    def readlink(path, *args, **kwargs):
        if str(path).startswith("/proc/"):
            raise FileNotFoundError(path)
        return real_readlink(path, *args, **kwargs)

    argv, out = _argv(work, harmless)
    monkeypatch.setattr(os, "readlink", readlink)
    with pytest.raises(ValueError, match="the place of the opened file can't be read"):
        main(argv)
    assert not out.exists()


@pytest.mark.parametrize("moved", ["out of it", "into it"])
def test_file_in_assets_final_before_or_after_the_reading_is_refused(tmp_path, monkeypatch, moved):
    work = tmp_path / "work"
    work.mkdir()
    final, outside = tmp_path / "elsewhere" / "assets" / "final", tmp_path / "outside"
    start, end = (final, outside) if moved == "out of it" else (outside, final)
    image = _render(start)
    end.mkdir(parents=True)
    link = work / image.name
    os.symlink(image, link)
    argv, out = _argv(work, image)
    argv[1] = str(link)

    def move():
        os.rename(image, end / image.name)
        link.unlink()
        os.symlink(outside / image.name, link)

    log = _watch_image(monkeypatch, image, after_read=move)
    with pytest.raises(ValueError, match="assets/final"):
        main(argv)
    assert log == ["open", "read"]
    assert not out.exists()


@pytest.mark.parametrize("when", ["before", "after"])
def test_another_file_in_the_place_of_the_opened_one_is_refused(tmp_path, monkeypatch, when):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(work / "ev")
    other = _render(tmp_path / "other")
    argv, out = _argv(work, image)
    real_readlink = os.readlink
    place = str(image)

    def swap():
        os.replace(other, image)

    def readlink(path, *args, **kwargs):  # the place as it was read just before the swap
        return place if str(path).startswith("/proc/") else real_readlink(path, *args, **kwargs)

    monkeypatch.setattr(os, "readlink", readlink)
    hook = "after_open" if when == "before" else "after_read"
    log = _watch_image(monkeypatch, image, **{hook: swap})
    with pytest.raises(ValueError, match="another file is in the place"):
        main(argv)
    assert log == (["open"] if when == "before" else ["open", "read"])
    assert not out.exists()


def test_deleted_file_is_refused(tmp_path, monkeypatch):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(work / "ev")
    argv, out = _argv(work, image)
    _watch_image(monkeypatch, image, after_read=image.unlink)
    with pytest.raises(ValueError, match="--evidence refuses"):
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


def test_image_file_named_final_in_a_folder_assets_is_accepted(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    image = _render(tmp_path / "elsewhere" / "assets")
    image = image.rename(image.parent / "final")
    argv, _ = _argv(work, image, repo_root=tmp_path / "elsewhere")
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

    other = replacement.read_bytes()

    def replace():  # in place, so a second read of the same open file would see it too
        with os.fdopen(os.open(image, os.O_WRONLY | os.O_TRUNC), "wb") as file:
            file.write(other)

    log = _watch_image(monkeypatch, image, after_read=replace)
    assert main(argv) == 0  # the first content's measurements match its sidecar
    assert log == ["open", "read"]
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

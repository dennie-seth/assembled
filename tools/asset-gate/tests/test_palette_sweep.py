"""Blender palette register + `palette-sweep` (T-0479, DL-33 / DL-34).

Every image is built in-process under ``tmp_path`` (no binary fixtures). The
palette files and the register are the real ones from the repo; the sweep root
is a throwaway ``assets/final``. The record validator (T-0476/T-0478) has its
own tests, so most tests inject a validator that accepts; a few use the real one.

Passing here means each slot has its registered colour. It says nothing about
P-4 between palettes or palette swaps, and no message may claim it does.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from asset_gate import cli
from asset_gate import palette_register as pr
from asset_gate import palette_sweep as ps
from asset_gate.palette import load_palette
from asset_gate.palette_register import REGISTER
from asset_gate.result import CheckResult

REPO = Path(__file__).resolve().parents[3]
HERO_FILE = "assets/final/palette/hero_signal_tower_palette.json"
HOME_FILE = "assets/final/palette/home_palette.json"
HERO_PIC = "2e7ef71d82284469c28b1dd3bb2d91aa9285f216d3e08239e585fed7f18b8a60"
HOME_REF = "9660a2c64d5695cb8657c76cd4e29fb0fc4c992435140047f8b0dca910036460"
GREEN = "#7ff0b0"
HERO_REL = "character/blender/player_idle.png"


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def accept(record, sidecar, repo_root) -> CheckResult:
    return CheckResult(check="blender_files", passed=True, reason="ok")


def reject(record, sidecar, repo_root) -> CheckResult:
    return CheckResult(check="blender_files", passed=False, reason="bad record")


HERO_PAL = load_palette(REPO / HERO_FILE)
HOME_PAL = load_palette(REPO / HOME_FILE)


def hero_table() -> list[tuple[int, int, int]]:
    return [HERO_PAL.rgb_by_index[i] for i in range(16)]


def indexed(table, pixels, transparent0=True) -> Image.Image:
    """16x16 mode-P image; ``pixels`` are indices cycled over the canvas."""
    flat = [c for rgb in table for c in rgb]
    flat += [0] * (768 - len(flat))
    im = Image.new("P", (16, 16), 0)
    im.putpalette(flat)
    data = np.resize(np.array(pixels, dtype=np.uint8), (16, 16))
    im.putdata(data.flatten().tolist())
    if transparent0:
        im.info["transparency"] = 0
    return im


def save(im: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if im.mode == "P" and "transparency" in im.info:
        im.save(path, transparency=im.info["transparency"])
    else:
        im.save(path)


def record(kind="hero", **over) -> dict:
    pal_file, ref = (HERO_FILE, HERO_PIC) if kind == "hero" else (HOME_FILE, HOME_REF)
    rec = {
        "origin": "blender",
        "palette_source": {"file": pal_file, "taken_from": ref, "world": "Signal Tower"},
        "palette_sha256": sha(REPO / pal_file),
        "palette_status": {"status": "final", "decided_by": "Dennie"},
        "palette_exception": None,
        "note": "n",
    }
    rec.update(over)
    return rec


GOGGLE = {
    "colour": "#00b004",
    "index": 15,
    "use": "goggle lens",
    "status": "decided",
    "allowed_by": "DL-34",
}


def put(root: Path, rel: str, im: Image.Image, rec: dict | None) -> None:
    save(im, root / rel)
    if rec is not None:
        side = (root / rel).with_name((root / rel).stem + ".provenance.json")
        side.write_text(json.dumps(rec))


@pytest.fixture
def root(tmp_path: Path) -> Path:
    """``<tmp repo>/assets/final``, holding copies of the real palette files."""
    final = tmp_path / "repo" / "assets" / "final"
    (final / "palette").mkdir(parents=True)
    for f in (HERO_FILE, HOME_FILE):
        (tmp_path / "repo" / f).write_bytes((REPO / f).read_bytes())
    return final


def repo_of(root: Path) -> Path:
    """The throwaway repo above a sweep root (any folder inside it)."""
    return next(p for p in (root, *root.parents) if (p / "assets" / "final" / "palette").is_dir())


def sweep(root, validator=accept, **kw):
    return ps.sweep_palettes(root, repo_root=repo_of(root), record_validator=validator, **kw)


def failed(results):
    return [r for r in results if not r.passed]


def hero_img(with_green=False):
    px = list(range(1, 15)) + ([15] if with_green else [])
    return indexed(hero_table(), px)


# ------------------------------------------------------------------ register


def test_register_has_two_entries_with_matching_files():
    assert [e.file for e in REGISTER] == [HERO_FILE, HOME_FILE]
    for e in REGISTER:
        assert e.file_sha256 == sha(REPO / e.file)
        assert e.world == "Signal Tower"
    assert REGISTER[0].reference_sha256 == HERO_PIC
    assert REGISTER[1].reference_sha256 == HOME_REF
    assert REGISTER[0].allowed_paths == ("character/blender/player_*.png",)


def test_hero_palette_file_has_dl34_slots():
    expected = [
        "#040907", "#040907", "#382115", "#2d281c", "#2c2b24", "#3b3425", "#473321",
        "#523222", "#3e403a", "#5b503a", "#5d5748", "#6d6e69", "#8e7958", "#828580",
        "#978260", "#00b004",
    ]  # fmt: skip
    assert [HERO_PAL.hex_by_index[i] for i in range(16)] == expected
    data = json.loads((REPO / HERO_FILE).read_text())
    assert HERO_PIC in data["source"]


def test_home_palette_is_unchanged():
    assert sha(REPO / HOME_FILE) == next(e for e in REGISTER if e.file == HOME_FILE).file_sha256


def test_green_is_registered_only_on_the_home_entry():
    hero, home = REGISTER
    assert all(x["colour"].lower() != GREEN for x in hero.exceptions)
    greens = [x for x in home.exceptions if x["colour"].lower() == GREEN]
    assert len(greens) == 1
    g = greens[0]
    assert g["index"] is None
    assert g["status"] == "decided"
    assert g["allowed_by"] == "DL-35"
    assert tuple(g["uses"]) == ("lamps", "tear", "resonance key", "occupied locker slot")
    assert g["allowed_by_use"] == {
        "lamps": "DL-35",
        "tear": "DL-35",
        "resonance key": "DL-35",
        "occupied locker slot": "DL-36",
    }
    assert "undecided" not in " ".join(
        (ps.__doc__ or "", pr.__doc__ or "")
    )
    assert not hasattr(ps, "UNDECIDED_GREEN")


# --------------------------------------------------------------- hero sheets


def test_hero_sheet_passes(root):
    put(root, HERO_REL, hero_img(), record())
    results = sweep(root)
    assert not failed(results), [r.reason for r in results]


def test_pass_message_does_not_claim_p4_or_swaps(root):
    put(root, HERO_REL, hero_img(), record())
    text = " ".join(r.reason for r in sweep(root) if "player_idle" in r.reason)
    assert "P-4" in text and "not checked" in text


def test_same_image_fails_under_non_hero_name(root):
    put(root, "character/blender/enemy_idle.png", hero_img(), record())
    assert failed(sweep(root))


def test_same_image_fails_in_another_class(root):
    put(root, "props/blender/player_idle.png", hero_img(), record())
    assert failed(sweep(root))


def test_same_image_fails_without_record(root):
    put(root, HERO_REL, hero_img(), None)
    assert any("record" in r.reason for r in failed(sweep(root)))


def test_invalid_record_fails(root):
    put(root, HERO_REL, hero_img(), record())
    assert failed(sweep(root, reject))


def test_record_outside_blender_folder_fails(root):
    put(root, "character/player_idle.png", hero_img(), record())
    assert any("blender" in r.reason for r in failed(sweep(root)))


def test_png_directly_in_blender_folder_without_class_fails(root):
    put(root, "blender/player_idle.png", hero_img(), record())
    assert failed(sweep(root))


@pytest.mark.parametrize(
    "mutate",
    [
        lambda r: r["palette_source"].update(file=HOME_FILE),
        lambda r: r["palette_source"].update(taken_from="0" * 64),
        lambda r: r["palette_source"].update(world="Elsewhere"),
        lambda r: r.update(palette_sha256="0" * 64),
        lambda r: r.update(palette_status={"status": "alternative", "decided_by": "x"}),
        lambda r: r.pop("palette_exception"),
    ],
)
def test_record_must_match_register(root, mutate):
    rec = record()
    mutate(rec)
    put(root, HERO_REL, hero_img(), rec)
    assert failed(sweep(root))


def test_unknown_world_says_so(root):
    rec = record()
    rec["palette_source"]["world"] = "Elsewhere"
    put(root, HERO_REL, hero_img(), rec)
    assert any("no palette in the register" in r.reason for r in failed(sweep(root)))


def test_alternative_status_fails_with_reason(root):
    alt = {"status": "alternative", "decided_by": "x"}
    put(root, HERO_REL, hero_img(), record(palette_status=alt))
    assert any("alternative" in r.reason for r in failed(sweep(root)))


# ---------------------------------------------------------------- exceptions


def test_green_used_with_decided_exception_passes(root):
    put(root, HERO_REL, hero_img(True), record(palette_exception=GOGGLE))
    assert not failed(sweep(root))


def test_green_used_with_null_fails(root):
    put(root, HERO_REL, hero_img(True), record())
    assert failed(sweep(root))


def test_green_not_used_with_exception_fails(root):
    put(root, HERO_REL, hero_img(False), record(palette_exception=GOGGLE))
    assert failed(sweep(root))


@pytest.mark.parametrize(
    "over",
    [
        {"status": "proposed", "allowed_by": None},
        {"status": "undecided", "allowed_by": None},
        {"status": "proposed"},
        {"allowed_by": "DL-1"},
        {"allowed_by": None},
        {"index": 14},
        {"index": None},
        {"colour": "#00b005"},
        {"colour": GREEN},
        {"colour": GREEN, "allowed_by": "DL-34"},
    ],
)
def test_bad_exception_fails(root, over):
    put(root, HERO_REL, hero_img(True), record(palette_exception={**GOGGLE, **over}))
    assert failed(sweep(root))


def test_green_7ff0b0_pixels_fail_even_with_any_exception(root):
    table = hero_table()
    table[15] = (0x7F, 0xF0, 0xB0)
    for ex in (None, {**GOGGLE, "colour": GREEN}, GOGGLE):
        put(root, HERO_REL, indexed(table, list(range(1, 16))), record(palette_exception=ex))
        assert failed(sweep(root))


def test_home_sheet_cannot_use_an_exception(root):
    put(root, "props/blender/lamp.png", indexed(
        [HOME_PAL.rgb_by_index[i] for i in range(16)], [1, 2, 3], transparent0=False
    ), record("home", palette_exception=GOGGLE))
    assert failed(sweep(root))


# ------------------------------------------------- the green #7ff0b0 (T-0484, DL-35)

LAMP_REL = "props/blender/lamp.png"


def green_ex(**over) -> dict:
    return {
        "colour": GREEN,
        "index": None,
        "use": "lamps",
        "status": "decided",
        "allowed_by": "DL-35",
        **over,
    }


def home_rgba(extra=None, alpha=255):
    """Unindexed home-palette picture; ``extra`` is one more (r, g, b) pixel."""
    arr = np.zeros((3, 4, 4), dtype=np.uint8)
    arr[..., :3] = HOME_PAL.rgb_by_index[3]
    arr[..., 3] = 255
    if extra is not None:
        arr[0, 0] = (*extra, alpha)
    return Image.fromarray(arr)


GREEN_RGB = (0x7F, 0xF0, 0xB0)


def put_green(root, ex, im=None, rel=LAMP_REL, **rec_over):
    put(root, rel, im if im is not None else home_rgba(GREEN_RGB),
        record("home", palette_exception=ex, **rec_over))


@pytest.mark.parametrize(
    "use",
    [
        "lamps",
        "tear",
        "resonance key",
        "lamps,tear",
        "lamps, tear, resonance key",
        "Resonance Key,TEAR , lamps",
        "  LAMPS  ",
    ],
)
def test_green_passes_unindexed_with_one_or_more_listed_uses(root, use):
    put_green(root, green_ex(use=use))
    results = sweep(root)
    assert not failed(results), [r.reason for r in results]


@pytest.mark.parametrize(
    "ex",
    [
        None,
        green_ex(use="coat"),
        green_ex(use="lamps, coat"),
        green_ex(use="coat, lamps"),
        green_ex(use="lamps, tear, resonance key, coat"),
        green_ex(use="lamps, lamps"),
        green_ex(use="lamps, LAMPS"),
        green_ex(use="lamps,"),
        green_ex(use=",lamps"),
        green_ex(use="lamps,,tear"),
        green_ex(use="lamps, ,tear"),
        green_ex(use=""),
        green_ex(use="   "),
        green_ex(use=None),
        green_ex(use=["lamps"]),
        green_ex(status="proposed"),
        green_ex(status="undecided", allowed_by=None),
        green_ex(allowed_by="DL-34"),
        green_ex(allowed_by="DL-1"),
        green_ex(allowed_by=None),
        green_ex(index=0),
        green_ex(index=15),
        green_ex(index=False),
        green_ex(colour="#00b004"),
        green_ex(colour="#7ff0b1"),
    ],
)
def test_green_fails_with_a_bad_exception(root, ex):
    put_green(root, ex)
    assert failed(sweep(root))


def test_failure_names_the_reason(root):
    put_green(root, None)
    assert any("palette_exception is null" in r.reason for r in failed(sweep(root)))
    put_green(root, green_ex(use="lamps, coat"))
    assert any("coat" in r.reason for r in failed(sweep(root)))
    put_green(root, green_ex(use="tear, TEAR"))
    assert any("more than once" in r.reason for r in failed(sweep(root)))
    put_green(root, green_ex(use="tear,"))
    assert any("empty" in r.reason for r in failed(sweep(root)))


def test_indexed_home_picture_showing_green_fails_whatever_the_record_says(root):
    table = [HOME_PAL.rgb_by_index[i] for i in range(15)] + [GREEN_RGB]
    im = indexed(table, [1, 2, 15], transparent0=False)
    for ex in (None, green_ex(), green_ex(index=15), green_ex(index=None, use="tear")):
        put_green(root, ex, im)
        assert failed(sweep(root))


def test_green_fails_on_a_hero_sheet(root):
    table = hero_table()
    table[15] = GREEN_RGB
    for ex in (None, green_ex(), green_ex(index=15), {**GOGGLE, "colour": GREEN}):
        put(root, HERO_REL, indexed(table, list(range(1, 16))), record(palette_exception=ex))
        assert failed(sweep(root))


def test_green_fails_unindexed_in_a_hero_path(root):
    put(root, HERO_REL, home_rgba(GREEN_RGB), record(palette_exception=green_ex()))
    assert failed(sweep(root))


def test_green_fails_in_another_world(root):
    rec = record("home", palette_exception=green_ex())
    rec["palette_source"]["world"] = "Elsewhere"
    put(root, LAMP_REL, home_rgba(GREEN_RGB), rec)
    assert failed(sweep(root))


def test_lens_green_still_fails_on_home_art(root):
    for ex in (None, {**GOGGLE, "index": None}, green_ex(colour="#00b004")):
        put(root, LAMP_REL, home_rgba((0, 0xB0, 4)), record("home", palette_exception=ex))
        assert failed(sweep(root))


def test_exception_does_not_open_other_colours(root):
    im = home_rgba(GREEN_RGB)
    arr = np.array(im)
    arr[1, 1, :3] = (1, 2, 3)
    put_green(root, green_ex(), Image.fromarray(arr))
    res = failed(sweep(root))
    assert res and "#010203" in res[0].reason


def test_green_one_step_away_fails_even_with_the_exception(root):
    for near in ((0x7F, 0xF0, 0xB1), (0x7E, 0xF0, 0xB0), (0x7F, 0xF1, 0xB0)):
        put_green(root, green_ex(), home_rgba(near))
        assert failed(sweep(root))


def test_green_next_to_its_neighbour_fails_even_when_green_is_present(root):
    im = home_rgba(GREEN_RGB)
    arr = np.array(im)
    arr[2, 3, :3] = (0x7F, 0xF0, 0xB1)
    put_green(root, green_ex(), Image.fromarray(arr))
    assert failed(sweep(root))


def test_record_naming_green_the_picture_does_not_show_fails(root):
    put_green(root, green_ex(), home_rgba())
    assert any("does not show" in r.reason for r in failed(sweep(root)))


def test_fully_transparent_green_needs_no_exception_and_cannot_justify_one(root):
    im = home_rgba(GREEN_RGB, alpha=0)
    put_green(root, None, im)
    assert not failed(sweep(root))
    put_green(root, green_ex(), im)
    assert failed(sweep(root))


def test_partly_transparent_green_counts_as_shown(root):
    im = home_rgba(GREEN_RGB, alpha=1)
    put_green(root, None, im)
    assert failed(sweep(root))
    put_green(root, green_ex(), im)
    assert not failed(sweep(root))


def test_green_exception_needs_the_rest_of_the_record_to_match(root):
    put_green(root, green_ex(), palette_status={"status": "alternative", "decided_by": "x"})
    assert failed(sweep(root))


def test_sweep_trusts_the_record_on_what_uses_the_green():
    text = (Path(ps.__file__)).read_text()
    assert "cannot see" in text and "trusts the record" in text
    assert "undecided" not in text.lower()


# ------------------------------------------- occupied locker slot (T-0510, DL-36)

LOCKER = "occupied locker slot"


@pytest.mark.parametrize(
    ("use", "cite"),
    [
        ("lamps", "DL-35"),
        ("lamps, tear", "DL-35"),
        ("Resonance Key,TEAR , lamps", "DL-35"),
        (LOCKER, "DL-36"),
        ("  OCCUPIED LOCKER SLOT ", "DL-36"),
        (f"lamps, {LOCKER}", "DL-36"),
        (f"{LOCKER}, tear", "DL-36"),
        (f"lamps, tear, resonance key, {LOCKER}", "DL-36"),
    ],
)
def test_use_passes_with_the_entry_that_allows_it(root, use, cite):
    put_green(root, green_ex(use=use, allowed_by=cite))
    results = sweep(root)
    assert not failed(results), [r.reason for r in results]


@pytest.mark.parametrize(
    ("use", "cite"),
    [
        ("lamps", "DL-36"),
        ("lamps, tear, resonance key", "DL-36"),
        (LOCKER, "DL-35"),
        (f"lamps, {LOCKER}", "DL-35"),
        (LOCKER, None),
        (LOCKER, ["DL-36"]),
        (LOCKER, ["DL-35", "DL-36"]),
        ("lamps", ["DL-35", "DL-36"]),
        ("lamps", ["DL-35"]),
        (LOCKER, "DL-34"),
        (LOCKER, "dl-36"),
    ],
)
def test_use_fails_with_the_wrong_entry(root, use, cite):
    put_green(root, green_ex(use=use, allowed_by=cite))
    assert failed(sweep(root))


@pytest.mark.parametrize(
    "use",
    [
        "locker",
        "locker slot",
        "empty locker slot",
        "occupied locker",
        f"{LOCKER}, {LOCKER}",
        f"{LOCKER},",
        f"empty locker slot, {LOCKER}",
    ],
)
def test_other_locker_uses_fail(root, use):
    put_green(root, green_ex(use=use, allowed_by="DL-36"))
    assert failed(sweep(root))


def test_locker_use_fails_on_a_hero_sheet(root):
    table = hero_table()
    table[15] = GREEN_RGB
    ex = green_ex(use=LOCKER, allowed_by="DL-36")
    for e in (ex, {**ex, "index": 15}):
        put(root, HERO_REL, indexed(table, list(range(1, 16))), record(palette_exception=e))
        assert failed(sweep(root))


def test_locker_use_fails_in_an_indexed_picture(root):
    table = [HOME_PAL.rgb_by_index[i] for i in range(15)] + [GREEN_RGB]
    im = indexed(table, [1, 2, 15], transparent0=False)
    for idx in (None, 15):
        put_green(root, green_ex(use=LOCKER, allowed_by="DL-36", index=idx), im)
        assert failed(sweep(root))


def test_locker_use_fails_in_another_world(root):
    rec = record("home", palette_exception=green_ex(use=LOCKER, allowed_by="DL-36"))
    rec["palette_source"]["world"] = "Elsewhere"
    put(root, LAMP_REL, home_rgba(GREEN_RGB), rec)
    assert failed(sweep(root))


def test_locker_use_opens_no_other_colour(root):
    arr = np.array(home_rgba(GREEN_RGB))
    arr[1, 1, :3] = (1, 2, 3)
    put_green(root, green_ex(use=LOCKER, allowed_by="DL-36"), Image.fromarray(arr))
    res = failed(sweep(root))
    assert res and "#010203" in res[0].reason
    for near in ((0x7F, 0xF0, 0xB1), (0, 0xB0, 4)):
        put_green(root, green_ex(use=LOCKER, allowed_by="DL-36"), home_rgba(near))
        assert failed(sweep(root))


def test_sweep_says_it_cannot_see_whether_the_locker_is_occupied():
    text = Path(ps.__file__).read_text()
    assert "locker is occupied" in text and "cannot see" in text


def test_success_message_names_palette_or_recorded_exception(root):
    put_green(root, green_ex(use=LOCKER, allowed_by="DL-36"))
    text = " ".join(r.reason for r in sweep(root) if "lamp.png" in r.reason)
    want = "each visible colour is in its registered palette or allowed by a recorded exception"
    assert want in text


# ------------------------------------------------------- indexed / slot rules


def test_hero_not_indexed_fails(root):
    rgba = hero_img().convert("RGBA")
    put(root, HERO_REL, rgba, record())
    results = failed(sweep(root))
    assert results and any("indexed" in r.reason for r in results)


def test_hero_slot0_not_transparent_fails(root):
    put(root, HERO_REL, indexed(hero_table(), list(range(1, 15)), transparent0=False), record())
    assert failed(sweep(root))


def test_swapped_slots_fail(root):
    table = hero_table()
    table[2], table[3] = table[3], table[2]
    put(root, HERO_REL, indexed(table, list(range(1, 15))), record())
    assert failed(sweep(root))


def test_swapping_slots_with_same_colour_passes(root):
    table = hero_table()
    table[0], table[1] = table[1], table[0]  # both #040907
    put(root, HERO_REL, indexed(table, list(range(1, 15))), record())
    assert not failed(sweep(root))


def test_colours_on_transparent_pixels_are_ignored(root):
    arr = np.zeros((3, 4, 4), dtype=np.uint8)
    arr[..., :3] = HOME_PAL.rgb_by_index[3]
    arr[..., 3] = 255
    arr[0, 0] = (250, 0, 250, 0)  # foreign colour, fully transparent
    put(root, "props/blender/lamp.png", Image.fromarray(arr), record("home"))
    assert not failed(sweep(root))
    arr[0, 0] = (250, 0, 250, 1)  # barely visible: now it counts
    put(root, "props/blender/lamp.png", Image.fromarray(arr), record("home"))
    assert failed(sweep(root))


def test_unindexed_home_image_checked_by_colour_and_slots_not_checked(root):
    rows = [HOME_PAL.rgb_by_index[i] for i in (2, 3, 5)]
    arr = np.zeros((3, 4, 4), dtype=np.uint8)
    arr[..., 3] = 255
    for i, c in enumerate(rows):
        arr[i, :, :3] = c
    put(root, "props/blender/wall.png", Image.fromarray(arr), record("home"))
    results = sweep(root)
    assert not failed(results)
    text = " ".join(r.reason for r in results if "wall" in r.reason)
    assert "not checked" in text and "slot" in text


def test_unindexed_home_image_with_foreign_colour_fails(root):
    arr = np.zeros((4, 4, 4), dtype=np.uint8)
    arr[..., 3] = 255
    arr[0, 0, :3] = (1, 2, 3)
    put(root, "props/blender/wall.png", Image.fromarray(arr), record("home"))
    assert failed(sweep(root))


# ------------------------------------------------------------- 2D art / leaks


def test_2d_image_with_hero_full_mapping_fails(root):
    put(root, "props/signal_tower/x.png", hero_img(), None)
    res = failed(sweep(root))
    assert res and "hero" in res[0].reason


def test_2d_image_sharing_some_colours_is_reported_not_failed(root):
    arr = np.zeros((4, 4, 4), dtype=np.uint8)
    arr[..., 3] = 255
    arr[0, 0, :3] = HERO_PAL.rgb_by_index[9]
    arr[1, 1, :3] = (1, 2, 3)
    put(root, "tiles/x.png", Image.fromarray(arr), None)
    results = sweep(root)
    assert not failed(results)
    assert any("review" in r.reason and "tiles/x.png" in r.reason for r in results)


@pytest.mark.parametrize("n", [255, 256, 257])
def test_2d_sharing_result_does_not_depend_on_colour_count(root, n):
    arr = np.zeros((32, 32, 4), dtype=np.uint8)
    arr[..., 3] = 255
    flat = arr.reshape(-1, 4)
    flat[0, :3] = HERO_PAL.rgb_by_index[9]
    k = 1
    while k < n:
        c = ((k * 7) % 256, (k // 256) % 256 + 100, 200 + (k % 50))
        if c != HERO_PAL.rgb_by_index[9]:
            flat[k, :3] = c
            k += 1
    assert len({tuple(p) for p in flat[:n, :3]}) == n
    flat[n:, :3] = flat[0, :3]
    put(root, "tiles/many.png", Image.fromarray(arr), None)
    results = sweep(root)
    assert not failed(results)
    assert any("review" in r.reason for r in results)


def test_2d_without_hero_colours_is_not_reported(root):
    arr = np.zeros((4, 4, 4), dtype=np.uint8)
    arr[..., 3] = 255
    arr[0, 0, :3] = (1, 2, 3)
    put(root, "tiles/plain.png", Image.fromarray(arr), None)
    results = sweep(root)
    assert not failed(results)
    assert not any("tiles/plain.png" in r.reason for r in results)


# ------------------------------------------------------- real validator / CLI


def test_real_validator_rejects_incomplete_record(root):
    put(root, HERO_REL, hero_img(), record())
    res = ps.sweep_palettes(root, repo_root=repo_of(root))
    assert failed(res)


def test_sweep_on_committed_assets_passes_without_exemptions():
    results = ps.sweep_palettes(REPO / "assets" / "final", repo_root=REPO)
    assert not failed(results), [r.reason for r in failed(results)]
    assert not (REPO / "tools/asset-gate/src/asset_gate/palette_baseline.txt").exists()


def test_cli_palette_sweep_exit_codes(root, capsys):
    argv = ["palette-sweep", str(REPO / "assets/final"), "--repo-root", str(REPO)]
    assert cli.main(argv) == 0
    put(root, HERO_REL, hero_img(), None)
    assert cli.main(["palette-sweep", str(root), "--repo-root", str(repo_of(root))]) == 1


# ------------------------------------------------------------ unchanged API


def test_existing_checks_unchanged_for_indexed_home_image():
    from asset_gate.palette import check_index_semantics, check_palette_membership

    im = indexed([HOME_PAL.rgb_by_index[i] for i in range(16)], [1, 2], transparent0=False)
    assert check_palette_membership(im, HOME_PAL).passed
    assert check_index_semantics(im, HOME_PAL).passed
    bad = hero_img()
    assert not check_palette_membership(bad, HOME_PAL).passed


# ------------------------------------------------------------------------ CI


def test_workflow_has_job_and_credits_filters():
    text = (REPO / ".github/workflows/ci-asset-gate.yml").read_text()
    head, _, rest = text.partition("concurrency:")
    pr, _, push = head.partition("  push:")
    assert '"CREDITS.md"' in pr and '"CREDITS.md"' in push
    assert "palette-sweep ../../assets/final" in rest


# ------------------------------------------------------- fix round 1 (T-0479)


def test_exception_use_must_match_register(root):
    put(root, HERO_REL, hero_img(True), record(palette_exception={**GOGGLE, "use": "coat"}))
    assert failed(sweep(root))


def test_exception_use_ignores_case_and_outer_spaces(root):
    ex = {**GOGGLE, "use": " Goggle LENS "}
    put(root, HERO_REL, hero_img(True), record(palette_exception=ex))
    assert not failed(sweep(root))


def test_final_folder_inside_final_is_not_a_hero_path(root):
    put(root, "final/character/blender/player_walk.png", hero_img(), record())
    assert failed(sweep(root))


def test_sweep_of_assets_dir_and_subfolders_use_same_paths(root):
    put(root, HERO_REL, hero_img(), record())
    assert not failed(sweep(root.parent))
    assert not failed(sweep(root / "character"))
    assert not failed(sweep(root / "character" / "blender"))


def test_sweep_root_given_with_dotdot_parts(root):
    put(root, HERO_REL, hero_img(), record())
    assert not failed(sweep(root / "character" / ".." / "character"))


def test_blender_sheet_outside_assets_final_is_not_checked(root):
    other = root.parents[1] / "elsewhere"
    put(other, "props/blender/x.png", hero_img(), None)
    assert not failed(ps.sweep_palettes(other, repo_root=root.parents[1]))


def test_transparent_indexed_image_with_hero_table_fails_in_blender_folder(root):
    put(root, "props/blender/ghost.png", indexed(hero_table(), [0]), record("home"))
    assert failed(sweep(root))


def test_png_extension_in_any_case_is_found(root):
    put(root, "props/blender/lamp.PNG", hero_img(), None)
    res = failed(sweep(root))
    assert any("lamp.PNG" in r.reason for r in res)
    assert any("lowercase" in r.reason for r in res)


def test_uppercase_png_outside_blender_is_checked_for_hero_mapping(root):
    put(root, "tiles/x.PNG", hero_img(), None)
    assert failed(sweep(root))


def test_swapped_unused_slots_fail(root):
    table = hero_table()
    table[5], table[6] = table[6], table[5]
    put(root, HERO_REL, indexed(table, [1, 2, 3]), record())
    assert failed(sweep(root))


def test_entry_after_slot_15_ignored_unless_used(root):
    table = hero_table() + [(1, 2, 3)]
    put(root, HERO_REL, indexed(table, [1, 2]), record())
    assert not failed(sweep(root))
    put(root, HERO_REL, indexed(table, [1, 16]), record())
    assert failed(sweep(root))


def test_changed_register_palette_file_fails_without_any_blender_sheet(root):
    put(root, "tiles/x.png", Image.new("RGB", (4, 4), (9, 9, 9)), None)
    hero = repo_of(root) / HERO_FILE
    hero.write_text(hero.read_text() + " ")
    assert any(HERO_FILE in r.reason for r in failed(sweep(root)))


def test_missing_register_palette_file_fails_and_names_it(root):
    put(root, "tiles/x.png", Image.new("RGB", (4, 4), (9, 9, 9)), None)
    (repo_of(root) / HOME_FILE).unlink()
    assert any(HOME_FILE in r.reason for r in failed(sweep(root)))


def test_missing_sweep_root_fails(tmp_path):
    assert failed(ps.sweep_palettes(tmp_path / "nope", repo_root=tmp_path))


def test_sweep_root_without_png_fails(root):
    assert failed(sweep(root))


def test_ci_arguments_from_tools_asset_gate_pass(monkeypatch):
    monkeypatch.chdir(REPO / "tools" / "asset-gate")
    assert cli.main(["palette-sweep", "../../assets/final", "--repo-root", "../../"]) == 0


def test_real_record_and_file_checks_pass_for_hero_and_home(tmp_path, monkeypatch):
    import dataclasses

    import test_blender_files as tbf

    repo, rec = tbf.hero_case(tmp_path / "bf", monkeypatch)
    hero_sha = tbf.sha(tbf.HERO_BYTES)
    repo.write(tbf.HERO_PATH, tbf.HERO_BYTES)
    for f in (HERO_FILE, HOME_FILE):
        repo.write(f, (REPO / f).read_bytes())
    home_ref = hero_sha  # the throwaway record lists only this picture as a reference
    register = tuple(
        dataclasses.replace(e, reference_sha256=hero_sha if e.name == "hero" else home_ref)
        for e in REGISTER
    )
    final = repo.root / "assets/final"
    (final / "blender" / "sheet.png").unlink()  # the throwaway record's own placeholder sheet
    (final / "blender" / "sheet.provenance.json").unlink(missing_ok=True)
    hero_png = final / "character/blender/player_idle.png"
    save(hero_img(), hero_png)
    rec["palette_source"] = {"file": HERO_FILE, "taken_from": hero_sha, "world": "Signal Tower"}
    rec["palette_sha256"] = sha(REPO / HERO_FILE)
    rec["palette_exception"] = None
    rec["output_sha256"] = sha(hero_png)
    home_rec = json.loads(json.dumps(rec))
    home_rec["palette_source"] = {
        "file": HOME_FILE,
        "taken_from": home_ref,
        "world": "Signal Tower",
    }
    home_rec["palette_sha256"] = sha(REPO / HOME_FILE)
    home_png = final / "props/blender/lamp.png"
    home_table = [HOME_PAL.rgb_by_index[i] for i in range(16)]
    save(indexed(home_table, [1, 2], transparent0=False), home_png)
    home_rec["output_sha256"] = sha(home_png)
    for rel, r in (("character/blender/player_idle", rec), ("props/blender/lamp", home_rec)):
        (final / (rel + ".provenance.json")).write_text(json.dumps(r))
    res = ps.sweep_palettes(final, repo_root=repo.root, register=register)
    assert not failed(res), [r.reason for r in failed(res)]
    assert any("2 in blender folders" in r.reason for r in res)

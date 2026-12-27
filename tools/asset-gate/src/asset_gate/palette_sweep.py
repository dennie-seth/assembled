"""Blender palette sweep (T-0479, DL-33 / DL-34).

Checks every PNG under a root (normally ``assets/final``):

* A PNG in a ``blender`` folder needs a valid Blender record beside it, and is
  checked against the palette ``palette_register.REGISTER`` gives for its path
  and world: the record's palette file, file sha256, reference sha256 and world
  must match the register; ``palette_status`` must be ``final``; every visible
  pixel must be a palette colour (indexed or not, any number of colours);
  an exception colour is legal only when the record's ``palette_exception``
  names it as the register has it. Indexed sheets also get slot meaning
  (index N resolves to slot N's colour); for sheets that are not indexed it is
  reported as "not checked", never as passed. Entries with ``transparent_slot0``
  (the hero) must be indexed with slot 0 fully transparent.
* A Blender record outside a ``blender`` folder fails.
* 2D art elsewhere: an indexed image carrying an exclusive palette's full slot
  mapping fails; one that merely shares some RGB values is reported for review
  and does not fail, whatever its colour count.

Passing means each slot has its registered colour. It says nothing about P-4
between palettes or about palette swaps.
"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import os
import re
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import Any

import numpy as np
from PIL import Image

from asset_gate.blender_files import check_blender_files
from asset_gate.blender_provenance import is_blender_record
from asset_gate.palette import _image_palette_rgb, load_palette
from asset_gate.palette_register import REGISTER, PaletteEntry
from asset_gate.result import CheckResult

CHECK_NAME = "palette_sweep"
UNDECIDED_GREEN = "#7ff0b0"
_HEX = re.compile(r"#[0-9a-f]{6}")
NOT_CLAIMED = "P-4 between palettes and palette swaps are not checked"

Validator = Callable[[Any, Path, Path], CheckResult]
Rgb = tuple[int, int, int]


def _hex(rgb: Rgb) -> str:
    return "#{:02x}{:02x}{:02x}".format(*rgb)


def _rgb(h: str) -> Rgb:
    return (int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16))


def _norm_world(v: Any) -> str | None:
    return v.strip().casefold() if isinstance(v, str) else None


def _parts(rel: str) -> tuple[str, ...]:
    """Path parts of *rel*, which is already relative to ``assets/final``."""
    return PurePosixPath(rel).parts


def rel_to_final(path: Path, repo_root: Path) -> str | None:
    """*path* relative to ``<repo_root>/assets/final`` (``..`` parts removed first),
    or ``None`` when it is not under it."""
    final = Path(os.path.normpath(Path(repo_root).absolute() / "assets" / "final"))
    full = Path(os.path.normpath(Path(path).absolute()))
    try:
        rel = full.relative_to(final)
    except ValueError:
        return None
    return rel.as_posix()


def in_blender_folder(rel: str) -> bool:
    return "blender" in _parts(rel)[:-1]


def _is_exclusive_path(rel: str, register=REGISTER) -> bool:
    return any(
        _path_matches(rel, p) for e in register if e.exclusive for p in e.allowed_paths
    )


def _path_matches(rel: str, pattern: str) -> bool:
    got, want = _parts(rel), PurePosixPath(pattern).parts
    return len(got) == len(want) and all(fnmatch.fnmatchcase(g, w) for g, w in zip(got, want))


def find_entry(rel: str, world: Any, register=REGISTER) -> tuple[PaletteEntry | None, str | None]:
    """The register entry for this path and world, or ``(None, why not)``."""
    w = _norm_world(world)
    same_world = [e for e in register if _norm_world(e.world) == w]
    if not same_world:
        return None, f"world {world!r} has no palette in the register"
    for e in same_world:
        if any(_path_matches(rel, p) for p in e.allowed_paths):
            return e, None
    return None, f"no register entry for world {world!r} allows the path {rel}"


# ------------------------------------------------------------------ pixels


def _visible(image: Image.Image) -> tuple[np.ndarray, np.ndarray]:
    """(RGBA array, visible mask) -- visible means alpha > 0."""
    rgba = np.array(image.convert("RGBA"))
    return rgba, rgba[..., 3] > 0


def _colours(rgba: np.ndarray, mask: np.ndarray) -> set[Rgb]:
    px = rgba[..., :3][mask]
    if px.size == 0:
        return set()
    return {tuple(int(x) for x in row) for row in np.unique(px.reshape(-1, 3), axis=0)}


def _slot0_alpha(image: Image.Image) -> int:
    tr = image.info.get("transparency")
    if isinstance(tr, bytes | bytearray):
        return tr[0] if tr else 255
    if isinstance(tr, int):
        return 0 if tr == 0 else 255
    return 255


# ------------------------------------------------------------------ exception


def _exception_problems(
    ex: Any, entry: PaletteEntry, shown: set[Rgb], is_indexed: bool
) -> list[str]:
    registered = {x["colour"].lower(): x for x in entry.exceptions}
    shown_exc = [c for c in registered if _rgb(c) in shown]
    if ex is None:
        return [f"{c} is shown but palette_exception is null" for c in shown_exc]
    if not isinstance(ex, dict):
        return ["palette_exception must be an object or null"]
    colour = ex.get("colour")
    c = colour.strip().lower() if isinstance(colour, str) else None
    if c == UNDECIDED_GREEN:
        return [f"{UNDECIDED_GREEN} is undecided (DL-33, DL-34) and is refused in every case"]
    if c is None or not _HEX.fullmatch(c) or c not in registered:
        return [f"palette_exception colour {colour!r} is not an exception the register allows"]
    reg = registered[c]
    out = []
    use = ex.get("use")
    if not isinstance(use, str) or use.strip().casefold() != str(reg["use"]).strip().casefold():
        out.append(f"palette_exception use is {use!r}, the register has {reg['use']!r}")
    if ex.get("status") != reg["status"]:
        out.append(f"palette_exception status is {ex.get('status')!r}, must be {reg['status']!r}")
    if ex.get("allowed_by") != reg["allowed_by"]:
        out.append(
            f"palette_exception allowed_by is {ex.get('allowed_by')!r}, "
            f"the register names {reg['allowed_by']!r}"
        )
    want_index = reg["index"] if is_indexed else None
    idx = ex.get("index")
    if isinstance(idx, bool) or idx != want_index:
        out.append(f"palette_exception index is {idx!r}, must be {want_index!r} here")
    if _rgb(c) not in shown:
        out.append(f"palette_exception names {c}, which the image does not show")
    return out


# ----------------------------------------------------------- blender sheet


def check_blender_palette(
    image: Image.Image,
    rec: dict,
    rel: str,
    repo_root: Path,
    register=REGISTER,
) -> CheckResult:
    """Check one Blender sheet against the palette the register gives it."""
    problems: list[str] = []

    def result(extra: str = "") -> CheckResult:
        if problems:
            return CheckResult(
                check=CHECK_NAME,
                passed=False,
                reason=f"{rel}: " + "; ".join(problems),
                details={"path": rel, "problems": problems},
            )
        return CheckResult(
            check=CHECK_NAME,
            passed=True,
            reason=f"{rel}: every visible colour is in its registered palette{extra}; "
            f"{NOT_CLAIMED}",
            details={"path": rel, "problems": []},
        )

    src = rec.get("palette_source")
    src = src if isinstance(src, dict) else {}
    entry, why = find_entry(rel, src.get("world"), register)
    if entry is None:
        problems.append(why or "no register entry")
        return result()

    if src.get("file") != entry.file:
        problems.append(f"palette_source.file is {src.get('file')!r}, register has {entry.file!r}")
    if rec.get("palette_sha256") != entry.file_sha256:
        problems.append("palette_sha256 does not match the register's file sha256")
    if src.get("taken_from") != entry.reference_sha256:
        problems.append("palette_source.taken_from does not match the register's reference sha256")
    status = rec.get("palette_status")
    st = status.get("status") if isinstance(status, dict) else None
    if st != "final":
        problems.append(f"palette_status is {st!r}; assets/final needs a 'final' palette")
    if "palette_exception" not in rec:
        problems.append("palette_exception is missing (use null when no exception is used)")

    pal_path = repo_root / entry.file
    try:
        actual = hashlib.sha256(pal_path.read_bytes()).hexdigest()
    except OSError:
        problems.append(f"register palette file {entry.file} cannot be read")
        return result()
    if actual != entry.file_sha256:
        problems.append(f"{entry.file} does not match the sha256 the register records")
        return result()
    pal = load_palette(pal_path)
    allowed = pal.rgb_set

    indexed = image.mode == "P"
    if entry.transparent_slot0 and not indexed:
        problems.append(f"{entry.name} sheets must be indexed (mode P), this is {image.mode}")
    rgba, mask = _visible(image)
    shown = _colours(rgba, mask)
    outside = sorted(_hex(c) for c in shown - allowed)
    if outside:
        problems.append(f"colours outside the {entry.name} palette: {', '.join(outside[:8])}")

    extra = ""
    if indexed:
        table = _image_palette_rgb(image)
        used = {int(i) for i in np.unique(np.array(image)[mask])}
        bad = []
        # Every table entry for the palette's own slots must match, used or not;
        # entries beyond them only matter when a visible pixel uses them.
        check = sorted(used | {i for i in range(pal.size) if i in table})
        for i in check:
            want = pal.rgb_by_index.get(i)
            if want is None or table.get(i) != want:
                got = table.get(i)
                bad.append(f"index {i} is {_hex(got) if got else 'unset'}, slot is "
                           f"{_hex(want) if want else 'undefined'}")
        if bad:
            problems.append("slot meaning: " + "; ".join(bad[:8]))
        if entry.transparent_slot0:
            if _slot0_alpha(image) != 0:
                problems.append("slot 0 is not declared fully transparent")
            if table.get(0) != pal.rgb_by_index[0]:
                problems.append("slot 0 does not hold its registered colour")
        extra = "; slot meaning checked"
    else:
        extra = "; slot meaning not checked (image is not indexed)"

    problems.extend(
        _exception_problems(rec.get("palette_exception"), entry, shown, indexed)
        if "palette_exception" in rec
        else []
    )
    return result(extra)


# ------------------------------------------------------------- 2D art leak


def check_hero_leak(image: Image.Image, rel: str, register=REGISTER, repo_root: Path | None = None):
    """For 2D art outside Blender folders: fail on an exclusive palette's full
    slot mapping, report (pass) a partial colour overlap, else ``None``."""
    repo_root = repo_root or Path(".")
    notes: list[str] = []
    for e in register:
        if not e.exclusive:
            continue
        try:
            pal = load_palette(repo_root / e.file)
        except (OSError, ValueError):
            continue  # reported once, by name, at the start of the sweep
        if image.mode == "P":
            table = _image_palette_rgb(image)
            n = pal.size
            if len(table) >= n and all(table.get(i) == pal.rgb_by_index[i] for i in range(n)):
                return CheckResult(
                    check=CHECK_NAME,
                    passed=False,
                    reason=f"{rel}: carries the full slot mapping of the {e.name} palette, "
                    f"which only {', '.join(e.allowed_paths)} may use",
                    details={"path": rel},
                )
        rgba, mask = _visible(image)
        shared = sorted(_hex(c) for c in _colours(rgba, mask) & pal.rgb_set)
        if shared:
            notes.append(f"{len(shared)} of the {e.name} palette's colours ({', '.join(shared)})")
    if notes:
        return CheckResult(
            check=CHECK_NAME,
            passed=True,
            reason=f"{rel}: shares {'; '.join(notes)}; reported for review, not a failure",
            details={"path": rel, "review": True},
        )
    return None


# ------------------------------------------------------------------- sweep


def _load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def sweep_palettes(
    root: Path | str,
    repo_root: Path | str = ".",
    register=REGISTER,
    record_validator: Validator | None = None,
) -> list[CheckResult]:
    """Run the palette checks over every PNG and Blender record under *root*."""
    root, repo_root = Path(root), Path(repo_root)
    validate = record_validator or check_blender_files
    results: list[CheckResult] = []
    n_png = n_blender = 0

    def fail(rel: str, msg: str) -> None:
        results.append(
            CheckResult(
                check=CHECK_NAME, passed=False, reason=f"{rel}: {msg}", details={"path": rel}
            )
        )

    # Every palette file in the register is compared once, whatever the sweep finds.
    for e in register:
        try:
            actual = hashlib.sha256((repo_root / e.file).read_bytes()).hexdigest()
        except OSError:
            fail(e.file, f"register palette file for the {e.name} palette is missing or unreadable")
            continue
        if actual != e.file_sha256:
            fail(e.file, f"does not match the sha256 the register records for the {e.name} palette")

    if not root.is_dir():
        fail(str(root), "sweep root does not exist or is not a directory")
        return results

    files = sorted(p for p in root.rglob("*") if p.is_file())

    for sidecar in files:
        if not sidecar.name.endswith(".provenance.json"):
            continue
        rel = rel_to_final(sidecar, repo_root)
        if rel is None or not is_blender_record(_load_json(sidecar)):
            continue
        if not in_blender_folder(rel):
            fail(rel, "a Blender record must be in a 'blender' folder (<class>/blender/)")
        elif not sidecar.with_name(sidecar.name[: -len(".provenance.json")] + ".png").is_file():
            fail(rel, "Blender record has no PNG beside it")

    for png in files:
        if png.suffix.lower() != ".png":
            continue
        n_png += 1
        rel = rel_to_final(png, repo_root)
        if rel is None:
            continue  # outside assets/final: not checked by this sweep
        blender = in_blender_folder(rel)
        if blender and png.suffix != ".png":
            fail(rel, "a PNG in a 'blender' folder must end in lowercase '.png'")
            continue
        try:
            image = Image.open(png)
            image.load()
        except Exception as exc:  # noqa: BLE001
            if blender:
                fail(rel, f"cannot be read as an image: {exc}")
            continue  # 2D art that cannot be read is another gate's concern

        if not blender:
            res = check_hero_leak(image, rel, register, repo_root)
            if res is not None:
                results.append(res)
            continue

        n_blender += 1
        if not _is_exclusive_path(rel, register):
            leak = check_hero_leak(image, rel, register, repo_root)
            if leak is not None and not leak.passed:
                results.append(leak)
                continue
        sidecar = png.with_name(png.stem + ".provenance.json")
        rec = _load_json(sidecar) if sidecar.is_file() else None
        if not isinstance(rec, dict) or not is_blender_record(rec):
            fail(rel, "a PNG in a 'blender' folder needs a Blender record beside it")
            continue
        valid = validate(rec, sidecar, repo_root)
        if not valid.passed:
            fail(rel, f"Blender record is not valid: {valid.reason}")
            continue
        results.append(check_blender_palette(image, rec, rel, repo_root, register))

    if n_png == 0:
        fail(str(root), "sweep root has no PNG at all, so nothing was checked")
        return results

    results.append(
        CheckResult(
            check=CHECK_NAME,
            passed=True,
            reason=f"scanned {n_png} PNG(s), {n_blender} in blender folders",
            details={"png": n_png, "blender": n_blender},
        )
    )
    return results

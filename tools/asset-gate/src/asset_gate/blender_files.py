"""Blender record file checks (T-0478).

Implements DL-33 (``docs/decision-log.md``, "Provenance") and DL-34 for
sidecars whose record goes to ``blender_provenance``: every file the record
names must exist in the repo and match its recorded sha256. T-0476 judged the
record's shape; this module opens the files.

Rules, by kind of file:

* **Required, hashed:** ``generator`` and every ``scripts[]`` entry (both must
  sit under ``assets/``, so a change to them starts CI), every workflow, LoRA
  training manifest, project drawing and ``palette_source.file`` -- nested ones
  included -- and the PNG beside the sidecar (``output_sha256``). Absent, not a
  regular file, a Git LFS pointer in place of the content, or a different
  sha256 all fail, naming the path.
* **Required, no hash:** each direct reference's ``license_text_path`` must be
  readable and not empty (DL-33 records no hash for it).
* **Optional:** a generated reference's picture and a LoRA's weight file. Absent
  is reported (``details["absent"]``) and does not fail; present must match. A
  weight file may be a Git LFS pointer whose ``oid`` is the recorded sha256.
  The exception is the DL-34 hero picture (``HERO_PICTURE_SHA256``): a sheet
  whose ``palette_source.taken_from`` is that picture needs it in the repo.
* **Paths:** repo-relative, forward slashes. Absolute paths, a path that leaves
  the repo with ``..``, and a symlink that points outside it all fail.
* **LoRA training manifests** must pass ``lora_manifest`` (T-0477), and every
  CC-BY / CC-BY-SA picture in them needs a credit in ``CREDITS.md``.
"""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any
from urllib.parse import unquote

from asset_gate.result import CheckResult

CHECK_NAME = "blender_files"

#: DL-34: the approved hero picture ``front_32.png``.
HERO_PICTURE_SHA256 = "2e7ef71d82284469c28b1dd3bb2d91aa9285f216d3e08239e585fed7f18b8a60"

_SHA = re.compile(r"[0-9a-f]{64}")
_LFS_MAGIC = b"version https://git-lfs.github.com/spec/v1"
_LFS_OID = re.compile(rb"^oid sha256:([0-9a-f]{64})$", re.MULTILINE)
_CC = re.compile(r"CC-BY(-SA)?-(\d\.\d)")
_MAX_DEPTH = 40


def _is_sha(v: Any) -> bool:
    return isinstance(v, str) and _SHA.fullmatch(v) is not None


def _lfs_pointer(data: bytes) -> bytes | None:
    """The oid of a Git LFS pointer (b"" if it has none), or None if not a pointer."""
    if len(data) > 1024 or not data.startswith(_LFS_MAGIC):
        return None
    m = _LFS_OID.search(data)
    return m.group(1) if m else b""


class _Ctx:
    def __init__(self, repo: Path) -> None:
        self.repo = repo.resolve()
        self.errors: list[str] = []
        self.absent: list[str] = []
        self.generated: list[dict] = []
        self.manifests: dict[str, bytes] = {}
        self.seen: set[tuple] = set()

    def err(self, msg: str) -> None:
        if msg not in self.errors:
            self.errors.append(msg)

    def resolve(self, rel: Any, *, under_assets: bool = False) -> Path | None:
        """The real path of a repo-relative *rel*, or None after recording why not."""
        if not isinstance(rel, str) or not rel.strip():
            self.err(f"{rel!r}: path must be a non-empty string")
            return None
        if (
            "\0" in rel
            or "\\" in rel
            or PurePosixPath(rel).is_absolute()
            or PureWindowsPath(rel).is_absolute()
        ):
            self.err(f"{rel}: path must be relative to the repo, with forward slashes")
            return None
        real = (self.repo / rel).resolve()
        if not real.is_relative_to(self.repo):
            self.err(f"{rel}: path leaves the repo (.. or a symlink pointing outside it)")
            return None
        if under_assets and not real.is_relative_to(self.repo / "assets"):
            self.err(f"{rel}: must be under assets/ so a change to it starts the asset checks")
            return None
        return real

    def read_required(self, rel: Any, *, under_assets: bool = False) -> bytes | None:
        real = self.resolve(rel, under_assets=under_assets)
        if real is None:
            return None
        if not real.is_file():
            what = "is not a regular file" if os.path.lexists(real) else "does not exist"
            self.err(f"{rel}: {what}")
            return None
        try:
            data = real.read_bytes()
        except OSError as exc:
            self.err(f"{rel}: cannot be read: {exc}")
            return None
        if _lfs_pointer(data) is not None:
            self.err(f"{rel}: is a Git LFS pointer, the content is missing (run git lfs pull)")
            return None
        return data

    def required_hashed(
        self, rel: Any, recorded: Any, what: str, *, under_assets: bool = False
    ) -> bytes | None:
        data = self.read_required(rel, under_assets=under_assets)
        if not _is_sha(recorded):
            self.err(f"{rel}: no recorded sha256 for {what} (need 64 lowercase hex characters)")
            return None
        if data is None:
            return None
        actual = hashlib.sha256(data).hexdigest()
        if actual != recorded:
            self.err(f"{rel}: sha256 mismatch for {what}: recorded {recorded}, file is {actual}")
            return None
        return data

    def optional_hashed(self, rel: Any, recorded: Any, what: str, *, weights: bool) -> None:
        real = self.resolve(rel)
        if real is None:
            return
        if not real.is_file():
            if os.path.lexists(real) and not real.is_symlink():
                self.err(f"{rel}: {what} is not a regular file")
            else:
                self.absent.append(f"{rel} ({what})")
            return
        try:
            data = real.read_bytes()
        except OSError as exc:
            self.err(f"{rel}: {what} cannot be read: {exc}")
            return
        oid = _lfs_pointer(data)
        if oid is not None:
            if weights and _is_sha(recorded) and oid.decode() == recorded:
                return
            if weights:
                self.err(f"{rel}: Git LFS pointer's oid is not the recorded sha256 of the {what}")
            else:
                self.err(f"{rel}: {what} is a Git LFS pointer, the content is missing")
            return
        actual = hashlib.sha256(data).hexdigest()
        if actual != recorded:
            self.err(f"{rel}: sha256 mismatch for {what}: recorded {recorded}, file is {actual}")


# ------------------------------------------------------------------- the walk


def _walk_input(c: _Ctx, item: Any, depth: int) -> None:
    rec = item.get("record") if isinstance(item, dict) else None
    if not isinstance(rec, dict) or depth > _MAX_DEPTH:
        return
    if rec.get("kind") == "generated":
        _walk_generated(c, rec, depth + 1)
    elif rec.get("kind") == "drawing":
        _walk_drawing(c, rec, depth + 1)


def _walk_drawing(c: _Ctx, d: Any, depth: int) -> None:
    if not isinstance(d, dict) or depth > _MAX_DEPTH:
        return
    key = ("drawing", d.get("path"), d.get("sha256"))
    if key not in c.seen:
        c.seen.add(key)
        c.required_hashed(d.get("path"), d.get("sha256"), "project drawing")
    for item in d.get("based_on") or []:
        _walk_input(c, item, depth)


def _walk_generated(c: _Ctx, g: Any, depth: int) -> None:
    if not isinstance(g, dict) or depth > _MAX_DEPTH:
        return
    c.generated.append(g)
    key = ("generated", g.get("path"), g.get("sha256"), g.get("workflow_path"))
    if key not in c.seen:
        c.seen.add(key)
        c.required_hashed(g.get("workflow_path"), g.get("workflow_sha256"), "workflow")
        if g.get("sha256") == HERO_PICTURE_SHA256:
            c.required_hashed(g.get("path"), HERO_PICTURE_SHA256, "DL-34 hero picture")
        elif g.get("path") is not None:
            c.optional_hashed(g.get("path"), g.get("sha256"), "generated picture", weights=False)
        lora = g.get("lora")
        if isinstance(lora, dict) and lora.get("path") is not None:
            c.optional_hashed(lora.get("path"), lora.get("sha256"), "LoRA weights", weights=True)
    for item in g.get("input_images") or []:
        _walk_input(c, item, depth)


# --------------------------------------------------------------------- credits


def _title_of(url: str) -> str:
    seg = unquote(url.split("?")[0].rstrip("/").rsplit("/", 1)[-1])
    if seg.startswith("File:"):
        seg = seg[5:]
    seg = seg.replace("_", " ")
    stem, dot, ext = seg.rpartition(".")
    return stem if dot and 0 < len(ext) <= 5 else seg


def _credit_blocks(text: str) -> list[tuple[str, str]]:
    """(entry text, the section's shared introductory text) for each bullet."""
    blocks: list[tuple[str, str]] = []
    sections: list[list[str]] = [[]]
    bullets: list[tuple[int, list[str]]] = []
    current: list[str] | None = None
    for line in text.splitlines():
        if line.startswith("#"):
            sections.append([])
            current = None
        elif line.lstrip().startswith(("- ", "* ")):
            current = [line]
            bullets.append((len(sections) - 1, current))
        elif not line.strip():
            current = None
        elif current is not None:
            current.append(line)
        else:
            sections[-1].append(line)
    for idx, lines in bullets:
        blocks.append((unquote(" ".join(lines)), " ".join(sections[idx])))
    return blocks


def _check_credits(c: _Ctx, manifest_rel: str, pictures: list) -> None:
    needed = [(p, _CC.fullmatch(p.license)) for p in pictures]
    needed = [(p, m) for p, m in needed if m]
    if not needed:
        return
    real = c.resolve("CREDITS.md")
    if real is None or not real.is_file():
        c.err(f"CREDITS.md: missing; {manifest_rel} has CC-BY / CC-BY-SA pictures needing credit")
        return
    blocks = _credit_blocks(real.read_text(encoding="utf-8", errors="replace"))
    for pic, m in needed:
        sa, ver = bool(m.group(1)), m.group(2)
        name = f"CC BY{'-SA' if sa else ''} {ver}"
        link = f"https://creativecommons.org/licenses/{'by-sa' if sa else 'by'}/{ver}/"
        url = unquote(pic.source)
        candidates = [(e, i) for e, i in blocks if url in e]
        if not candidates:
            c.err(f"CREDITS.md: no credit for picture {pic.id} ({pic.source}) from {manifest_rel}")
            continue
        entry, intro = candidates[0]
        missing = [
            label
            for label, ok in (
                (f"title {_title_of(pic.source)!r}", _title_of(pic.source) in entry),
                (f"author {pic.author!r}", pic.author in entry),
                (f"licence name {name!r}", name in entry),
                (f"licence link {link}", link in entry),
                (
                    "the statement that it was used for LoRA training",
                    bool(re.search(r"train", entry + " " + intro, re.I))
                    and "lora" in (entry + " " + intro).lower(),
                ),
            )
            if not ok
        ]
        if missing:
            c.err(f"CREDITS.md: credit for picture {pic.id} lacks {', '.join(missing)}")


def _check_manifest(c: _Ctx, rel: Any, recorded: Any) -> None:
    data = c.required_hashed(rel, recorded, "LoRA training manifest")
    if data is None or rel in c.manifests:
        return
    c.manifests[rel] = data
    from asset_gate.lora_manifest import _load

    mod = _load()
    try:
        manifest = mod.load_blender_manifest(c.repo / rel, root=c.repo)
    except (mod.BlenderManifestError, OSError, ValueError) as exc:
        c.err(f"{rel}: fails the Blender training manifest check: {exc}")
        return
    _check_credits(c, rel, manifest.pictures)


# ---------------------------------------------------------------------- driver


def _sidecar_png(c: _Ctx, sidecar: Path) -> str | None:
    suffix = ".provenance.json"
    if not sidecar.name.endswith(suffix):
        c.err(f"{sidecar.name}: not a .provenance.json sidecar; cannot find the PNG beside it")
        return None
    png = sidecar.with_name(sidecar.name[: -len(suffix)] + ".png")
    try:
        return png.absolute().relative_to(c.repo).as_posix()
    except ValueError:
        try:
            return png.resolve().relative_to(c.repo).as_posix()
        except ValueError:
            c.err(f"{png}: the sidecar is outside the repo")
            return None


def check_blender_files(
    record: dict, sidecar_path: Path | str, repo_root: Path | str
) -> CheckResult:
    """Check every file a Blender record names (DL-33, DL-34, T-0478).

    Args:
        record: the Blender provenance record (a dict).
        sidecar_path: the ``*.provenance.json`` the record was read from; the
            PNG ``output_sha256`` hashes sits beside it with the same stem.
        repo_root: the repository root every path in the record is relative to.

    Returns:
        ``CheckResult`` that passes iff no required file is missing, unsafe,
        an LFS pointer or mismatching. ``details["errors"]`` lists the
        problems and ``details["absent"]`` the optional files that were not
        there (reported, not failed).
    """
    c = _Ctx(Path(repo_root))
    if not isinstance(record, dict):
        c.err("record is not an object")
    else:
        gen = record.get("generator")
        c.required_hashed(
            gen, record.get("generator_hash"), "generator (generator_hash)", under_assets=True
        )
        for s in record.get("scripts") or []:
            if isinstance(s, dict):
                c.required_hashed(s.get("path"), s.get("sha256"), "script", under_assets=True)

        for d in record.get("direct_references") or []:
            if not isinstance(d, dict):
                continue
            data = c.read_required(d.get("license_text_path"))
            if data is not None and not data.strip():
                c.err(f"{d.get('license_text_path')}: licence text is empty")

        for g in record.get("generated_references") or []:
            _walk_generated(c, g, 1)
        for d in record.get("project_drawings") or []:
            _walk_drawing(c, d, 1)
        for t in record.get("lora_training") or []:
            if isinstance(t, dict):
                _check_manifest(c, t.get("manifest_path"), t.get("manifest_sha256"))

        ps = record.get("palette_source")
        if isinstance(ps, dict):
            c.required_hashed(ps.get("file"), record.get("palette_sha256"), "palette file")
            if ps.get("taken_from") == HERO_PICTURE_SHA256:
                if not any(g.get("sha256") == HERO_PICTURE_SHA256 for g in c.generated):
                    c.err(
                        f"{HERO_PICTURE_SHA256}: the DL-34 hero picture is the palette source but "
                        "no generated reference lists it"
                    )

        png = _sidecar_png(c, Path(sidecar_path))
        if png is not None:
            c.required_hashed(png, record.get("output_sha256"), "finished sheet (output_sha256)")

    if c.errors:
        n = len(c.errors)
        return CheckResult(
            check=CHECK_NAME,
            passed=False,
            reason=(
                f"blender record files fail ({n} problem{'s' * (n != 1)}): " + "; ".join(c.errors)
            ),
            details={"errors": list(c.errors), "absent": list(c.absent)},
        )
    reason = "every file the blender record names is present and matches"
    if c.absent:
        reason += "; not checked (absent): " + ", ".join(c.absent)
    details = {"errors": [], "absent": list(c.absent)}
    return CheckResult(check=CHECK_NAME, passed=True, reason=reason, details=details)

"""Blender record file checks (T-0478).

Implements DL-33 (``docs/decision-log.md``, "Provenance") and DL-34 for
sidecars whose record goes to ``blender_provenance``: every file the record
names must exist in the repo and match its recorded sha256. T-0476 judged the
record's shape; this module opens the files, and only after the shape check
has passed (a record that fails it is reported with its reasons and no file is
opened, so a wrongly typed field can never raise here).

Rules, by kind of file:

* **Required, hashed:** ``generator`` and every ``scripts[]`` entry (both must
  sit under ``assets/``, so a change to them starts CI), every workflow, LoRA
  training manifest, project drawing and ``palette_source.file`` -- nested ones
  included -- and the PNG beside the sidecar (``output_sha256``). Absent, not a
  regular file, a Git LFS pointer in place of the content, or a different
  sha256 all fail, naming the path. Every reference is checked, also a second
  one to a picture already seen: it may record another workflow or LoRA.
* **Required, no hash:** a drawing's ``script`` (anywhere in the repo, it need
  not be under ``assets/``), and each direct reference's ``license_text_path``,
  which must be readable UTF-8 text and not empty (DL-33 records no hash).
* **Optional:** a generated reference's picture and a LoRA's weight file. Absent
  is reported (``details["absent"]``) and does not fail; present must match. A
  weight file may be a Git LFS pointer whose ``oid`` is the recorded sha256.
  The exception is the DL-34 hero picture (``HERO_PICTURE_SHA256``): a hero
  sheet -- ``assets/final/character/blender/player_*`` with world Signal
  Tower -- must take its palette from it, list it in ``generated_references``,
  and have it in the repo, matching.
* **Git LFS pointers** are exactly three lines (version, one ``oid sha256:``,
  one ``size`` with a whole number), LF or CRLF; anything else that starts like
  a pointer is a broken pointer and never matches.
* **Paths:** repo-relative, forward slashes. Absolute paths, a path that leaves
  the repo with ``..``, and a symlink that points outside it all fail.
* **LoRA training manifests** must pass ``lora_manifest`` (T-0477), and every
  CC-BY / CC-BY-SA picture in them needs a credit line in ``CREDITS.md``,
  compared part by part (see ``_check_credits``).
"""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any
from urllib.parse import unquote

from asset_gate.blender_provenance import check_blender_provenance
from asset_gate.blender_workflow import check_workflow
from asset_gate.result import CheckResult

CHECK_NAME = "blender_files"

#: DL-34: the approved hero picture ``front_32.png``.
HERO_PICTURE_SHA256 = "2e7ef71d82284469c28b1dd3bb2d91aa9285f216d3e08239e585fed7f18b8a60"
_HERO_SHEET_DIR = ("assets", "final", "character", "blender")

_SHA = re.compile(r"[0-9a-f]{64}")
_LFS_MAGIC = b"version https://git-lfs.github.com/spec/v1"
_LFS_POINTER = re.compile(
    rb"version https://git-lfs\.github\.com/spec/v1(?P<nl>\r?\n)"
    rb"oid sha256:(?P<oid>[0-9a-f]{64})(?P=nl)"
    rb"size [0-9]+(?P=nl)?"
)
_CC = re.compile(r"CC-BY(-SA)?-(\d\.\d)")
_MAX_DEPTH = 40


def _is_sha(v: Any) -> bool:
    return isinstance(v, str) and _SHA.fullmatch(v) is not None


def _lfs_pointer(data: bytes) -> bytes | None:
    """The oid of a Git LFS pointer, b"" for a broken one, None if not a pointer."""
    if len(data) > 1024 or not data.startswith(_LFS_MAGIC):
        return None
    m = _LFS_POINTER.fullmatch(data)
    return m.group("oid") if m else b""


class _Ctx:
    def __init__(self, repo: Path) -> None:
        self.repo = repo.resolve()
        self.errors: list[str] = []
        self.absent: list[str] = []
        self.manifests: set[str] = set()
        self.hero_sheet = False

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
        try:
            real = (self.repo / rel).resolve()
        except (OSError, RuntimeError, ValueError) as exc:
            self.err(f"{rel}: cannot be resolved (symlink loop?): {exc}")
            return None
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
                self.err(
                    f"{rel}: Git LFS pointer is broken or its oid is not the recorded "
                    f"sha256 of the {what}"
                )
            else:
                self.err(f"{rel}: {what} is a Git LFS pointer, the content is missing")
            return
        actual = hashlib.sha256(data).hexdigest()
        if actual != recorded:
            self.err(f"{rel}: sha256 mismatch for {what}: recorded {recorded}, file is {actual}")

    def read_text(self, rel: str) -> str | None:
        """The UTF-8 text of a repo file, or None after recording why not.

        Read through ``read_required``, so a Git LFS pointer is not text.
        """
        data = self.read_required(rel)
        if data is None:
            return None
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError as exc:
            self.err(f"{rel}: cannot be read as UTF-8 text: {exc}")
        return None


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
    c.required_hashed(d.get("path"), d.get("sha256"), "project drawing")
    if d.get("script") is not None:
        c.read_required(d["script"])
    for item in d.get("based_on") or []:
        _walk_input(c, item, depth)


def _walk_generated(c: _Ctx, g: Any, depth: int) -> None:
    if not isinstance(g, dict) or depth > _MAX_DEPTH:
        return
    # Every record is checked, also a second one to a picture already seen:
    # it may record another workflow or another LoRA.
    wf = c.required_hashed(g.get("workflow_path"), g.get("workflow_sha256"), "workflow")
    if wf is not None:
        for msg in check_workflow(g, wf, g["workflow_path"]):  # T-0480
            c.err(msg)
    if c.hero_sheet and g.get("sha256") == HERO_PICTURE_SHA256:
        c.required_hashed(g.get("path"), HERO_PICTURE_SHA256, "DL-34 hero picture")
    elif g.get("path") is not None:
        c.optional_hashed(g.get("path"), g.get("sha256"), "generated picture", weights=False)
    lora = g.get("lora")
    if isinstance(lora, dict) and lora.get("path") is not None:
        c.optional_hashed(lora.get("path"), lora.get("sha256"), "LoRA weights", weights=True)
    for item in g.get("input_images") or []:
        _walk_input(c, item, depth)


# --------------------------------------------------------------------- credits

#: ``- [title](source address) by author, [CC BY-SA 4.0](licence address) (`id`)`
_CREDIT_LINE = re.compile(
    r"[-*]\s+\[(?P<title>.+?)\]\((?P<url>(?:[^()\s]|\([^()\s]*\))+)\)\s+by\s+(?P<author>.+?),\s+"
    r"\[(?P<lname>[^\]]+)\]\((?P<lurl>(?:[^()\s]|\([^()\s]*\))+)\)\s+\(`(?P<id>[^`]+)`\)(?P<rest>.*)"
)
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")
_TRAINING_SENTENCE = re.compile(
    r"(?:each was |all were |it was )?used to train the lora\b", re.IGNORECASE
)
_COMMONS_SUFFIX = " / Wikimedia Commons"
_UPLOADER_NOTE = "(uploader; no author named"


def _title_of(url: str) -> str:
    """The file name in a Commons address, without ``File:`` and the extension."""
    seg = unquote(url.split("?")[0].rstrip("/").rsplit("/", 1)[-1])
    if seg.startswith("File:"):
        seg = seg[5:]
    seg = seg.replace("_", " ")
    stem, dot, ext = seg.rpartition(".")
    return stem if dot and 0 < len(ext) <= 5 else seg


def _credit_entries(text: str) -> list[tuple[str, str]]:
    """(entry text, the text at the start of its section) for each bullet.

    A section runs from one heading to the next; its start is what comes before
    its first bullet. Line breaks inside an entry or the start text are spaces.
    """
    entries: list[tuple[list[str], list[str]]] = []
    intro: list[str] = []
    seen_bullet = False
    current: list[str] | None = None
    for line in text.splitlines():
        stripped = line.strip()
        if line.startswith("#"):
            intro, seen_bullet, current = [], False, None
        elif stripped.startswith(("- ", "* ")):
            seen_bullet = True
            current = [stripped]
            entries.append((current, intro))
        elif not stripped:
            current = None
        elif current is not None:
            current.append(stripped)
        elif not seen_bullet:
            intro.append(stripped)
    return [(" ".join(parts), " ".join(start)) for parts, start in entries]


def _states_training(text: str) -> bool:
    """True if a sentence of the text starts with one of the four accepted forms.

    The forms, in any letter case, line breaks counting as spaces:
    "Each was used to train the LoRA", "All were used to train the LoRA",
    "It was used to train the LoRA" and "Used to train the LoRA". Nothing else
    counts, so "None of these were used to train the LoRA" does not.
    """
    for sentence in _SENTENCE_END.split(" ".join(text.split())):
        if _TRAINING_SENTENCE.match(sentence):
            return True
    return False


def _author_problem(pic: Any, mapped: str | None, got: str) -> str | None:
    if mapped is not None:
        if got != mapped:
            return f"author {mapped!r} (credit has {got!r})"
        if pic.author_from == "uploader" and _UPLOADER_NOTE not in mapped:
            return f"author text for an uploader needs '{_UPLOADER_NOTE}...)' (has {mapped!r})"
        return None
    if pic.author_from == "uploader":
        # The name, then the note, compared as two parts.
        if got.startswith(f"{pic.author} {_UPLOADER_NOTE}") and got.endswith(")"):
            return None
        return (
            f"author {pic.author!r} followed by '{_UPLOADER_NOTE}...)' "
            f"(an uploader with no author named; credit has {got!r})"
        )
    expected = pic.author.removesuffix(_COMMONS_SUFFIX)
    return None if got == expected else f"author {expected!r} (credit has {got!r})"


def _credit_problems(
    pic: Any, m: re.Match, intro: str, mapping: dict, name: str, link: str
) -> list[str]:
    problems = []
    title = mapping.get("title", _title_of(pic.source))
    if m["title"] != title:
        problems.append(f"title {title!r} (credit has {m['title']!r})")
    problem = _author_problem(pic, mapping.get("author"), m["author"])
    if problem:
        problems.append(problem)
    if m["lname"] != name:
        problems.append(f"licence name {name!r} (credit has {m['lname']!r})")
    if m["lurl"] != link:
        problems.append(f"licence link {link} (credit has {m['lurl']})")
    if not _states_training(m["rest"]) and not _states_training(intro):
        problems.append("the statement that it was used for LoRA training")
    return problems


def _check_credits(c: _Ctx, manifest_rel: str, manifest: Any) -> None:
    """Every CC-BY / CC-BY-SA picture needs a line in CREDITS.md that matches it.

    The line format is the one ``CREDITS.md`` uses::

        - [title](source address) by author, [CC BY-SA 4.0](licence address) (`id`)

    Each part is compared exactly: the source address after decoding percent
    codes, the title (the file name in the address, unless the manifest's
    ``credits`` mapping gives it), the author (the picture's author without a
    final `` / Wikimedia Commons``, or the mapping's text; an uploader is the
    name plus the note ``(uploader; no author named...)``; a mapped author text
    for an uploader picture must carry that note too), the licence name
    with its version and the licence address. The training statement is a
    sentence that starts with one of "Each was used to train the LoRA", "All
    were used to train the LoRA", "It was used to train the LoRA" or "Used to
    train the LoRA" (any letter case), after the picture id on the line or at
    the start of its section. If several lines have one address, one correct
    line is enough.
    """
    needed = [(p, _CC.fullmatch(p.license)) for p in manifest.pictures]
    needed = [(p, m) for p, m in needed if m]
    if not needed:
        return
    real = c.resolve("CREDITS.md")
    if real is None:
        return
    text = c.read_text("CREDITS.md")
    if text is None:
        c.err(f"CREDITS.md: needed for the CC-BY / CC-BY-SA pictures in {manifest_rel}")
        return
    parsed = []
    for entry, intro in _credit_entries(text):
        m = _CREDIT_LINE.fullmatch(entry)
        if m:
            parsed.append((m, intro))
    for pic, cc in needed:
        sa, ver = bool(cc.group(1)), cc.group(2)
        name = f"CC BY{'-SA' if sa else ''} {ver}"
        link = f"https://creativecommons.org/licenses/{'by-sa' if sa else 'by'}/{ver}/"
        url = unquote(pic.source)
        mapping = manifest.credits.get(pic.id, {})
        lines = [(m, intro) for m, intro in parsed if unquote(m["url"]) == url]
        if not lines:
            c.err(
                f"CREDITS.md: no credit line for picture {pic.id} ({pic.source}) from "
                f"{manifest_rel}; expected '- [title](address) by author, [{name}](link) (`id`)'"
            )
            continue
        first: list[str] | None = None
        for m, intro in lines:
            problems = _credit_problems(pic, m, intro, mapping, name, link)
            if not problems:
                first = None
                break
            first = first or problems
        if first:
            c.err(
                f"CREDITS.md: credit for picture {pic.id} has a wrong or missing "
                + "; ".join(first)
            )


def _check_manifest(c: _Ctx, rel: Any, recorded: Any) -> None:
    data = c.required_hashed(rel, recorded, "LoRA training manifest")
    if data is None or rel in c.manifests:
        return
    c.manifests.add(rel)
    from asset_gate.lora_manifest import _load

    mod = _load()
    try:
        manifest = mod.load_blender_manifest(c.repo / rel, root=c.repo)
    except (mod.BlenderManifestError, OSError, ValueError) as exc:
        c.err(f"{rel}: fails the Blender training manifest check: {exc}")
        return
    _check_credits(c, rel, manifest)


# ---------------------------------------------------------------------- driver


def _repo_rel(c: _Ctx, path: Path) -> str | None:
    try:
        # Drop the ``..`` parts first: CI passes ``../../assets``.
        return Path(os.path.normpath(path.absolute())).relative_to(c.repo).as_posix()
    except ValueError:
        try:
            return path.resolve().relative_to(c.repo).as_posix()
        except (ValueError, OSError, RuntimeError):
            return None


def _sidecar_png(c: _Ctx, sidecar: Path) -> str | None:
    suffix = ".provenance.json"
    if not sidecar.name.endswith(suffix):
        c.err(f"{sidecar.name}: not a .provenance.json sidecar; cannot find the PNG beside it")
        return None
    png = _repo_rel(c, sidecar.with_name(sidecar.name[: -len(suffix)] + ".png"))
    if png is None:
        c.err(f"{sidecar}: the sidecar is outside the repo")
    return png


def _is_hero_sheet(png_rel: str | None, record: dict) -> bool:
    """A Signal Tower sheet at ``assets/final/character/blender/player_*.png`` (DL-34)."""
    if png_rel is None:
        return False
    parts = PurePosixPath(png_rel).parts
    if len(parts) != len(_HERO_SHEET_DIR) + 1 or parts[:-1] != _HERO_SHEET_DIR:
        return False
    if not (parts[-1].startswith("player_") and parts[-1].endswith(".png")):
        return False
    world = (record.get("palette_source") or {}).get("world")
    return isinstance(world, str) and world.strip().casefold() == "signal tower"


def _result(c: _Ctx, shape: CheckResult | None = None) -> CheckResult:
    if shape is not None:
        errors = [
            f"{e['field']}: {e['message']}" if e["field"] else e["message"]
            for e in shape.details.get("errors", [])
        ]
        return CheckResult(
            check=CHECK_NAME,
            passed=False,
            reason=f"{shape.reason}; no file it names was opened",
            details={"errors": errors, "absent": []},
        )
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


def check_blender_files(
    record: Any, sidecar_path: Path | str, repo_root: Path | str
) -> CheckResult:
    """Check every file a Blender record names (DL-33, DL-34, T-0478).

    The record check of ``blender_provenance`` (T-0476) runs first; if it
    fails, its reasons are reported and no file is opened.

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
    sidecar = Path(sidecar_path)
    rel = _repo_rel(c, sidecar)
    if rel is not None and rel.startswith("assets/"):
        rel = rel[len("assets/") :]  # the way a sweep rooted at assets/ names it
    shape = check_blender_provenance(record, rel)
    if not shape.passed:
        return _result(c, shape)

    png = _sidecar_png(c, sidecar)
    c.hero_sheet = _is_hero_sheet(png, record)

    c.required_hashed(
        record.get("generator"),
        record.get("generator_hash"),
        "generator (generator_hash)",
        under_assets=True,
    )
    for s in record["scripts"]:
        c.required_hashed(s.get("path"), s.get("sha256"), "script", under_assets=True)

    for d in record["direct_references"]:
        text = c.read_text(d.get("license_text_path"))
        if text is not None and not text.strip():
            c.err(f"{d.get('license_text_path')}: licence text is empty")

    for g in record["generated_references"]:
        _walk_generated(c, g, 1)
    for d in record["project_drawings"]:
        _walk_drawing(c, d, 1)
    for t in record["lora_training"]:
        _check_manifest(c, t.get("manifest_path"), t.get("manifest_sha256"))

    ps = record["palette_source"]
    c.required_hashed(ps.get("file"), record.get("palette_sha256"), "palette file")
    if c.hero_sheet:
        if ps.get("taken_from") != HERO_PICTURE_SHA256:
            c.err(
                f"{png}: a Signal Tower hero sheet takes its palette from the DL-34 picture "
                f"{HERO_PICTURE_SHA256}, not {ps.get('taken_from')}"
            )
        if not any(
            isinstance(g, dict) and g.get("sha256") == HERO_PICTURE_SHA256
            for g in record["generated_references"]
        ):
            c.err(
                f"{HERO_PICTURE_SHA256}: the DL-34 hero picture must be an entry in "
                "generated_references of a hero sheet"
            )

    if png is not None:
        c.required_hashed(png, record.get("output_sha256"), "finished sheet (output_sha256)")
    return _result(c)

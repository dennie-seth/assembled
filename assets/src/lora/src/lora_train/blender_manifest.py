"""Blender training manifest check (DL-33, T-0477).

DL-33 accepts a LoRA for Blender references when it is trained on pictures
licensed MIT, CC0, CC-BY or CC-BY-SA, and its manifest lists every picture
plus the training settings. This module checks exactly that and no more: any
number of pictures above zero, any unique ids, no curation notes. The 2D
pipeline's loader (``manifest.load_corpus``) is separate and unchanged.

A manifest holds the picture list and the training settings either inline
(``pictures`` / ``training_settings``) or as pointers
(``pictures_file`` / ``training_settings_file``: ``{"path", "sha256"}``, a
relative path that must stay inside the root, symlinks included); exactly one
form of each. A bare picture list without settings is refused.

Standard library only, so tools/asset-gate can use it without installing the
training packages.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import pathlib
import re
import tomllib
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, unquote, urlsplit

from lora_train.picture_policy import blender_license_allowed

MANIFEST_VERSION = "1"
_SHA256_RE = re.compile(r"[0-9a-f]{64}")
_REPO_ROOT = pathlib.Path(__file__).resolve().parents[5]
_HOST_LABEL_RE = re.compile(r"[^\W_](?:[\w-]*[^\W_])?")
_COMMONS_BASE = "https://commons.wikimedia.org/wiki/"


class BlenderManifestError(ValueError):
    """The manifest does not meet DL-33's rules."""


@dataclass(frozen=True)
class Picture:
    id: str
    source: str
    author: str
    license: str
    sha256: str
    #: Which key the author text came from: "author", "uploader" or "attribution".
    author_from: str = "author"


@dataclass(frozen=True)
class BlenderManifest:
    pictures: list[Picture]
    training_settings: dict[str, Any]
    #: Optional ``credits``: picture id -> {"title"?, "author"?}, the exact text
    #: CREDITS.md shows where it rightly differs from the one worked out from
    #: the picture's own fields (T-0478).
    credits: dict[str, dict[str, str]] = field(default_factory=dict)


def _text(entry: dict, *keys: str) -> str | None:
    for k in keys:
        v = entry.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def _commons_url(where: str, commons: Any) -> str:
    if not isinstance(commons, str) or not commons.startswith("File:") or not commons[5:].strip():
        raise BlenderManifestError(f"{where}: commons_file needs a title after 'File:'")
    return _COMMONS_BASE + quote(commons.strip().replace(" ", "_"), safe=":,()_-.!~*'")


def _same_page(a: str, b: str) -> bool:
    def norm(u: str) -> str:
        sp = urlsplit(u)
        return unquote(sp.path).replace(" ", "_").rstrip("/")

    return norm(a) == norm(b) and urlsplit(a).netloc.lower() == urlsplit(b).netloc.lower()


def _valid_http_url(url: Any) -> bool:
    """An http(s) address with a well-formed host and a valid port, no white space."""
    if not isinstance(url, str) or any(c.isspace() or not c.isprintable() for c in url):
        return False
    try:
        parts = urlsplit(url)
        host = parts.hostname
        parts.port  # noqa: B018 - raises ValueError on a bad port
    except ValueError:
        return False
    if parts.scheme not in ("http", "https") or not host:
        return False
    if parts.netloc.rpartition("@")[2].startswith("["):
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return False
        return True
    return all(_HOST_LABEL_RE.fullmatch(label) for label in host.split("."))


def _picture(entry: Any, index: int) -> Picture:
    where = f"picture #{index + 1}"
    if not isinstance(entry, dict):
        raise BlenderManifestError(f"{where}: must be an object")
    pid = _text(entry, "id")
    if pid is None:
        raise BlenderManifestError(f"{where}: id is required")
    where = f"picture {pid!r}"

    source = entry.get("source_url")
    if source is not None:
        if not _valid_http_url(source):
            raise BlenderManifestError(
                f"{where}: source_url must be an http(s) address with a host"
            )
    if "commons_file" in entry:
        page = _commons_url(where, entry["commons_file"])
        if source is None:
            source = page
        elif not _same_page(source, page):
            raise BlenderManifestError(f"{where}: source_url and commons_file are different pages")
    if source is None:
        raise BlenderManifestError(f"{where}: source_url (or commons_file) is required")

    author_from = next((k for k in ("author", "uploader", "attribution") if _text(entry, k)), None)
    if author_from is None:
        raise BlenderManifestError(f"{where}: author or a named uploader is required")
    author = _text(entry, author_from)
    assert author is not None

    lic = entry.get("license")
    if not isinstance(lic, str) or not blender_license_allowed(lic):
        raise BlenderManifestError(
            f"{where}: license {lic!r} refused (accepted: MIT, CC0, CC-BY-<version>, "
            "CC-BY-SA-<version>)"
        )

    sha = entry.get("sha256")
    if not isinstance(sha, str) or not _SHA256_RE.fullmatch(sha):
        raise BlenderManifestError(f"{where}: sha256 must be 64 lowercase hex chars")
    return Picture(
        id=pid, source=source, author=author, license=lic, sha256=sha, author_from=author_from
    )


def _read_pointer(
    base: pathlib.Path, root: pathlib.Path, pointer: Any, what: str
) -> tuple[pathlib.Path, bytes]:
    if not isinstance(pointer, dict):
        raise BlenderManifestError(f"{what}: must be an object with path and sha256")
    rel, sha = pointer.get("path"), pointer.get("sha256")
    if not isinstance(rel, str) or not rel:
        raise BlenderManifestError(f"{what}: path is required")
    if not isinstance(sha, str) or not _SHA256_RE.fullmatch(sha):
        raise BlenderManifestError(f"{what}: sha256 must be 64 lowercase hex chars")
    try:
        absolute = pathlib.PurePath(rel).is_absolute() or pathlib.PureWindowsPath(rel).is_absolute()
        if "\0" in rel or absolute:
            raise BlenderManifestError(f"{what}: path must be relative")
        path = (base / rel).resolve()
        if not path.is_relative_to(root.resolve()):
            raise BlenderManifestError(f"{what}: {rel} leaves the allowed root")
        raw = path.read_bytes()
    except (OSError, ValueError, RuntimeError) as exc:
        raise BlenderManifestError(f"{what}: cannot read {rel!r}: {exc}") from exc
    actual = hashlib.sha256(raw).hexdigest()
    if actual != sha:
        raise BlenderManifestError(f"{what}: sha256 mismatch for {rel} (file is {actual})")
    return path, raw


def _parse(path: pathlib.Path, raw: bytes, what: str) -> dict:
    try:
        text = raw.decode("utf-8")
        data = tomllib.loads(text) if path.suffix == ".toml" else json.loads(text)
    except (ValueError, UnicodeDecodeError) as exc:
        raise BlenderManifestError(f"{what}: cannot parse {path.name}: {exc}") from exc
    if not isinstance(data, dict):
        raise BlenderManifestError(f"{what}: {path.name} must hold an object")
    return data


def _num(v: Any) -> bool:
    return (
        isinstance(v, int | float) and not isinstance(v, bool) and math.isfinite(v) and v > 0
    )


def _check_settings(s: Any) -> None:
    def section(name: str) -> dict:
        v = s.get(name) if isinstance(s, dict) else None
        return v if isinstance(v, dict) else {}

    base = section("model").get("base_checkpoint")
    if not isinstance(base, str) or not base.strip():
        raise BlenderManifestError("training settings: model.base_checkpoint must be text")
    train, net = section("train"), section("network")
    for key in ("resolution", "learning_rate"):
        if not _num(train.get(key)):
            raise BlenderManifestError(f"training settings: train.{key} must be a number > 0")
    given = [k for k in ("num_epochs", "max_steps") if k in train]
    if not given:
        raise BlenderManifestError(
            "training settings: train.num_epochs or train.max_steps is required"
        )
    for key in given:
        if not _num(train[key]):
            raise BlenderManifestError(f"training settings: train.{key} must be a number > 0")
    if not _num(net.get("rank")):
        raise BlenderManifestError("training settings: network.rank must be a number > 0")


_CREDIT_KEYS = ("title", "author")


def _credits(raw: Any, ids: set[str]) -> dict[str, dict[str, str]]:
    """The optional ``credits`` mapping: picture id -> {"title"?, "author"?}, exact text."""
    if not isinstance(raw, dict):
        raise BlenderManifestError("credits: must be an object of picture id -> {title, author}")
    out: dict[str, dict[str, str]] = {}
    for pid, entry in raw.items():
        if pid not in ids:
            raise BlenderManifestError(f"credits: unknown picture id {pid!r}")
        if not isinstance(entry, dict) or not entry:
            raise BlenderManifestError(f"credits: {pid!r} needs a title, an author or both")
        for key, value in entry.items():
            if key not in _CREDIT_KEYS:
                raise BlenderManifestError(f"credits: {pid!r} has unknown key {key!r}")
            if not isinstance(value, str) or not value.strip():
                raise BlenderManifestError(f"credits: {pid!r}.{key} must be non-empty text")
        out[pid] = dict(entry)
    return out


def _one_of(data: dict, inline: str, pointer: str) -> None:
    if (inline in data) == (pointer in data):
        raise BlenderManifestError(f"exactly one of {inline!r} and {pointer!r} is required")


def load_blender_manifest(
    path: pathlib.Path | str, root: pathlib.Path | str | None = None
) -> BlenderManifest:
    """Load and check a Blender training manifest. Raises BlenderManifestError.

    ``root`` bounds pointer paths (default: the repo this code is in).
    """
    path = pathlib.Path(path)
    root = pathlib.Path(root) if root is not None else _REPO_ROOT
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise BlenderManifestError(f"cannot read manifest {path.name}: {exc}") from exc
    if not isinstance(data, dict):
        raise BlenderManifestError("manifest must be a JSON object")
    if data.get("manifest_version") != MANIFEST_VERSION:
        raise BlenderManifestError(
            f"manifest_version must be {MANIFEST_VERSION!r}, got {data.get('manifest_version')!r}"
        )
    # `allowed_licenses` (or any other field) never widens the policy: it is not read.
    base = path.parent
    _one_of(data, "pictures", "pictures_file")
    _one_of(data, "training_settings", "training_settings_file")

    if "pictures_file" in data:
        ppath, raw = _read_pointer(base, root, data["pictures_file"], "pictures_file")
        pdata = _parse(ppath, raw, "pictures_file")
        if ("pictures" in pdata) == ("refs" in pdata):
            raise BlenderManifestError("pictures_file: exactly one of 'pictures' and 'refs'")
        entries = pdata.get("pictures", pdata.get("refs"))
    else:
        entries = data["pictures"]
    if not isinstance(entries, list) or not entries:
        raise BlenderManifestError("pictures: a non-empty list is required")
    pictures = [_picture(e, i) for i, e in enumerate(entries)]
    ids = [p.id for p in pictures]
    if len(ids) != len(set(ids)):
        dupes = sorted({i for i in ids if ids.count(i) > 1})
        raise BlenderManifestError(f"duplicate picture ids: {dupes}")

    if "training_settings_file" in data:
        pointer = data["training_settings_file"]
        spath, raw = _read_pointer(base, root, pointer, "training_settings_file")
        settings = _parse(spath, raw, "training_settings_file")
    else:
        settings = data["training_settings"]
    _check_settings(settings)
    credits = _credits(data["credits"], set(ids)) if "credits" in data else {}
    return BlenderManifest(pictures=pictures, training_settings=settings, credits=credits)

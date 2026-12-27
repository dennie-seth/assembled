"""Blender training manifest check (DL-33, T-0477).

DL-33 accepts a LoRA for Blender references when it is trained on pictures
licensed MIT, CC0, CC-BY or CC-BY-SA, and its manifest lists every picture
plus the training settings. This module checks exactly that and no more: any
number of pictures above zero, any unique ids, no curation notes. The 2D
pipeline's loader (``manifest.load_corpus``) is separate and unchanged.

A manifest holds the picture list and the training settings either inline
(``pictures`` / ``training_settings``) or as pointers
(``pictures_file`` / ``training_settings_file``: ``{"path", "sha256"}``, path
relative to the manifest). A bare picture list without settings is refused.

Standard library only, so tools/asset-gate can use it without installing the
training packages.
"""

from __future__ import annotations

import hashlib
import json
import pathlib
import re
import tomllib
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from lora_train.picture_policy import blender_license_allowed

MANIFEST_VERSION = "1"
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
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


@dataclass(frozen=True)
class BlenderManifest:
    pictures: list[Picture]
    training_settings: dict[str, Any]


def _text(entry: dict, *keys: str) -> str | None:
    for k in keys:
        v = entry.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def _picture(entry: Any, index: int) -> Picture:
    where = f"picture #{index + 1}"
    if not isinstance(entry, dict):
        raise BlenderManifestError(f"{where}: must be an object")
    pid = _text(entry, "id")
    if pid is None:
        raise BlenderManifestError(f"{where}: id is required")
    where = f"picture {pid!r}"

    source = _text(entry, "source")
    commons = entry.get("commons_file")
    if source is None and commons is not None:
        if not isinstance(commons, str) or not commons.startswith("File:") or len(commons) < 6:
            raise BlenderManifestError(f"{where}: commons_file must start with 'File:'")
        source = _COMMONS_BASE + quote(commons.replace(" ", "_"), safe=":,()_-.!~*'")
    if source is None:
        raise BlenderManifestError(f"{where}: source (or commons_file) is required")

    author = _text(entry, "author", "uploader", "attribution")
    if author is None:
        raise BlenderManifestError(f"{where}: author or a named uploader is required")

    lic = entry.get("license")
    if not isinstance(lic, str) or not blender_license_allowed(lic):
        raise BlenderManifestError(
            f"{where}: license {lic!r} refused (accepted: MIT, CC0, CC-BY-<version>, "
            "CC-BY-SA-<version>)"
        )

    sha = entry.get("sha256")
    if not isinstance(sha, str) or not _SHA256_RE.match(sha):
        raise BlenderManifestError(f"{where}: sha256 must be 64 lowercase hex chars")
    return Picture(id=pid, source=source, author=author, license=lic, sha256=sha)


def _read_pointer(base: pathlib.Path, pointer: Any, what: str) -> tuple[pathlib.Path, bytes]:
    if not isinstance(pointer, dict):
        raise BlenderManifestError(f"{what}: must be an object with path and sha256")
    rel, sha = pointer.get("path"), pointer.get("sha256")
    if not isinstance(rel, str) or not rel:
        raise BlenderManifestError(f"{what}: path is required")
    if not isinstance(sha, str) or not _SHA256_RE.match(sha):
        raise BlenderManifestError(f"{what}: sha256 must be 64 lowercase hex chars")
    path = base / rel
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise BlenderManifestError(f"{what}: cannot read {rel}: {exc.strerror}") from exc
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


def load_blender_manifest(path: pathlib.Path | str) -> BlenderManifest:
    """Load and check a Blender training manifest. Raises BlenderManifestError."""
    path = pathlib.Path(path)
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

    if "pictures_file" in data:
        ppath, raw = _read_pointer(base, data["pictures_file"], "pictures_file")
        pdata = _parse(ppath, raw, "pictures_file")
        entries = pdata.get("pictures", pdata.get("refs"))
    else:
        entries = data.get("pictures")
    if not isinstance(entries, list) or not entries:
        raise BlenderManifestError("pictures: a non-empty list is required")
    pictures = [_picture(e, i) for i, e in enumerate(entries)]
    ids = [p.id for p in pictures]
    if len(ids) != len(set(ids)):
        dupes = sorted({i for i in ids if ids.count(i) > 1})
        raise BlenderManifestError(f"duplicate picture ids: {dupes}")

    if "training_settings_file" in data:
        spath, raw = _read_pointer(base, data["training_settings_file"], "training_settings_file")
        settings = _parse(spath, raw, "training_settings_file")
    else:
        settings = data.get("training_settings")
    if not isinstance(settings, dict) or not settings:
        raise BlenderManifestError(
            "training settings are required: a picture list alone is not a training record"
        )
    return BlenderManifest(pictures=pictures, training_settings=settings)

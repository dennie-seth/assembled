"""Gate check: a Blender-reference LoRA's training manifest (DL-33, T-0477).

Thin CheckResult wrapper over ``lora_train.blender_manifest``, which is standard
library only. The training packages need not be installed: the source tree at
``assets/src/lora/src`` is put on ``sys.path`` for the import.
"""

from __future__ import annotations

import pathlib
import sys

from asset_gate.result import CheckResult

_LORA_SRC = pathlib.Path(__file__).resolve().parents[4] / "assets" / "src" / "lora" / "src"


def _load():
    try:
        from lora_train import blender_manifest
    except ImportError:
        sys.path.insert(0, str(_LORA_SRC))
        try:
            from lora_train import blender_manifest
        finally:
            sys.path.remove(str(_LORA_SRC))
    return blender_manifest


def check_blender_training_manifest(
    path: pathlib.Path | str, root: pathlib.Path | str | None = None
) -> CheckResult:
    """Pass when the manifest meets DL-33's picture-licence and settings rules."""
    mod = _load()
    try:
        manifest = mod.load_blender_manifest(path, root=root)
    except (mod.BlenderManifestError, OSError, ValueError) as exc:
        return CheckResult("blender_training_manifest", False, str(exc))
    return CheckResult(
        "blender_training_manifest",
        True,
        f"{len(manifest.pictures)} pictures with accepted licences and training settings",
        {"pictures": len(manifest.pictures)},
    )

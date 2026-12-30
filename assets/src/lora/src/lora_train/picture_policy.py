"""Named picture-licence policies for LoRA training pictures.

``default`` is the 2D pipeline's existing rule set (``manifest.ALLOWED_LICENSES``,
unchanged). ``blender`` is DL-33's rule for LoRAs that make Blender references:
MIT, CC0, and CC-BY / CC-BY-SA with a version. Public domain without CC0 is
refused. A file's own ``allowed_licenses`` list never feeds either policy.

Standard library only, so it can be used without the training packages.
"""

from __future__ import annotations

import re
from collections.abc import Callable

_BLENDER_RE = re.compile(r"^(?:MIT|CC0(?:-1\.0)?|CC-BY(?:-SA)?-(?:1\.0|2\.0|2\.1|2\.5|3\.0|4\.0))$")


def blender_license_allowed(license_id: str) -> bool:
    """DL-33: MIT, CC0, CC-BY-<ver>, CC-BY-SA-<ver>. Nothing else."""
    return isinstance(license_id, str) and _BLENDER_RE.fullmatch(license_id) is not None


def _default_license_allowed(license_id: str) -> bool:
    from lora_train.manifest import ALLOWED_LICENSES

    return license_id in ALLOWED_LICENSES


_POLICIES: dict[str, Callable[[str], bool]] = {
    "default": _default_license_allowed,
    "blender": blender_license_allowed,
}


def license_allowed(policy: str, license_id: str) -> bool:
    """Whether ``license_id`` passes the named policy. Unknown policy raises."""
    try:
        check = _POLICIES[policy]
    except (KeyError, TypeError):
        raise ValueError(
            f"unknown picture policy {policy!r}; known: {sorted(_POLICIES)}"
        ) from None
    return check(license_id)

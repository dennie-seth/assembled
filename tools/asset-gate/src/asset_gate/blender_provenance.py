"""Blender provenance record check (T-0476).

Implements DL-33 (``docs/decision-log.md``, "Provenance") for sidecars whose
``origin`` is ``"blender"``: every field the decision defines must be present
and well formed, and the top-level ``model_hash`` must stay empty -- a Blender
render has no model, so it is never filled with a made-up value.

This module judges the *record only*. It never opens, reads or hashes a file
the record names (that is the next card), and it does not judge palettes or
the values of the character-gate fields.

Record shape. DL-33 is the authority; the names it leaves open are fixed here:

* text fields are non-empty strings; SHA-256 fields are 64 lowercase hex
  characters; ``blender_build_hash`` is Blender's own build id and is *not*
  SHA-256 shaped; seeds are whole numbers (``bool`` is not one, 0 is);
* ``null`` is accepted only where a field genuinely may not apply
  (``run_id``, ``motion_source``, ``palette_exception``, ``palette_exception.index``,
  ``palette_exception.allowed_by`` while undecided, and ``lora`` for the one
  material sheet DL-33 names), and then ``note`` must be non-empty;
* ``input_images[]`` items are ``{sha256, workflow_input, record}`` where
  ``record`` is ``{kind: generated|drawing|picture, sha256, ...}`` checked by
  the rules for that kind. The depth limit is ``MAX_DEPTH`` = 32 levels (a
  generated reference or project drawing is level 1; each image below it adds
  one): 32 levels pass, 33 fail with "nested deeper than 32 levels". Every
  kind, ``picture`` included, is refused if it contains itself. A ``picture``
  record holds only ``kind`` and ``sha256`` and is accepted only if that
  sha256 is a listed MIT direct reference;
* the material sheet (``MATERIAL_SHEET_SHA256``) is recognised by hash wherever
  it appears and is allowed only as a ``generated_references`` entry with
  ``lora: null``, named by ``palette_source.taken_from`` with ``palette_source.file``
  exactly ``assets/final/palette/home_palette.json`` and world Signal Tower; its
  ``input_images`` must hold the layout drawing it was made from, with a script;
* a record with a non-null ``motion_class`` needs a ``motion_source``;
* ``base_model`` is SDXL base 1.0 and ``other_models`` are the two IP-Adapter
  files DL-33 lists, each matched on name, source, licence and sha256 together.
"""

from __future__ import annotations

import re
from pathlib import Path, PurePosixPath
from typing import Any

from asset_gate.result import CheckResult

CHECK_NAME = "provenance_blender"

#: Nesting deeper than this is refused (also what stops a runaway chain).
MAX_DEPTH = 32

#: DL-33: the material sheet, accepted with no LoRA only as the colour source
#: of the Signal Tower home palette.
MATERIAL_SHEET_SHA256 = "9660a2c64d5695cb8657c76cd4e29fb0fc4c992435140047f8b0dca910036460"

#: The only home palette file the material sheet may be the source of.
HOME_PALETTE_FILE = "assets/final/palette/home_palette.json"
# DL-33 names the script that draws the material sheet's layout drawing.
MATERIAL_LAYOUT_SCRIPT = "tools/comfy-client/scripts/generate_material_template.py"

SDXL_BASE = {
    "name": "sd_xl_base_1.0.safetensors",
    "license": "OpenRAIL++-M",
    "sha256": "31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b",
}

_IP_ADAPTER_SOURCES = frozenset({"h94/IP-Adapter", "https://huggingface.co/h94/IP-Adapter"})
#: DL-33 "Generated references": the two accepted IP-Adapter files, by sha256.
ACCEPTED_OTHER_MODELS = {
    "3f5062b8400c94b7159665b21ba5c62acdcd7682262743d7f2aefedef00e6581": {
        "name": "ip-adapter-plus_sdxl_vit-h.safetensors",
        "source": _IP_ADAPTER_SOURCES,
        "license": frozenset({"Apache-2.0"}),
    },
    "6ca9667da1ca9e0b0f75e46bb030f7e011f44f86cbfb8d5a36590fcd7507b030": {
        "name": "CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors",
        "source": _IP_ADAPTER_SOURCES,
        "license": frozenset({"Apache-2.0"}),
    },
}

CHARACTER_FIELDS = (
    "motion_class",
    "frame_delta_range",
    "arm_c_benchmark",
    "beats_arm_c_benchmark",
)

_MISSING = object()
_SHA = re.compile(r"[0-9a-f]{64}")
_KINDS = ("generated", "drawing", "picture")


# --------------------------------------------------------------------- routing


def _one_edit_from_blender(word: str) -> bool:
    """True if *word* is one added, missing, wrong or swapped letter away from
    ``blender`` (or is ``blender``)."""
    target = "blender"
    if word == target:
        return True
    if len(word) == len(target):
        diff = [i for i in range(len(word)) if word[i] != target[i]]
        if len(diff) == 1:
            return True  # wrong letter
        return (
            len(diff) == 2
            and diff[1] == diff[0] + 1
            and word[diff[0]] == target[diff[1]]
            and word[diff[1]] == target[diff[0]]
        )  # two neighbouring letters swapped
    if abs(len(word) - len(target)) != 1:
        return False
    longer, shorter = (word, target) if len(word) > len(target) else (target, word)
    return any(longer[:i] + longer[i + 1 :] == shorter for i in range(len(longer)))


def is_blender_record(provenance: Any) -> bool:
    """True if the record must go through `check_blender_provenance`.

    A fixed rule, not a similarity score. A record goes to the Blender check
    when ANY of these holds:

    1. a key starts with ``blender_`` in any letter case (``Blender_version``);
    2. ``origin`` is present and is not a string (``null``, a list, an object);
    3. ``origin`` contains ``blender`` in any letter case
       (``blender 5.1``, ``blender-render``);
    4. ``origin``, stripped and lowercased, is exactly ``blender`` or is
       one added, missing, wrong or swapped letter away from it
       (``Blender``, `` blender``, ``blendr``, ``blenders``, ``blendre``, and
       ``blended``, which is one wrong letter away and is refused on purpose).

    Everything else keeps the old model-hash check -- ``blend`` (two letters
    short), ``diffusion``, a missing ``origin``, a key named just ``blender``.
    Only an ``origin`` that is exactly ``blender`` can pass the Blender check.
    """
    if not isinstance(provenance, dict):
        return False
    if any(isinstance(k, str) and k.casefold().startswith("blender_") for k in provenance):
        return True
    if "origin" not in provenance:
        return False
    origin = provenance["origin"]
    if not isinstance(origin, str):
        return True
    lowered = origin.casefold()
    return "blender" in lowered or _one_edit_from_blender(lowered.strip())


# ------------------------------------------------------------------- machinery


class _Ctx:
    def __init__(self) -> None:
        self.errors: list[tuple[str, str]] = []
        self.direct_shas: set[str] = set()
        self.top_generated_shas: set[str] = set()
        self.drawing_shas: set[str] = set()
        self.loras: set[str] = set()
        #: palette_source names the material sheet, at the one home palette file,
        #: for the Signal Tower world -- the only way the material sheet is allowed.
        self.material_null_lora_ok = False

    def err(self, field: str, message: str) -> None:
        self.errors.append((field, message))


def _join(base: str, key: str) -> str:
    return f"{base}.{key}" if base else key


def _is_sha(v: Any) -> bool:
    return isinstance(v, str) and _SHA.fullmatch(v) is not None


def _is_text(v: Any) -> bool:
    return isinstance(v, str) and v.strip() != ""


def _is_whole(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _get(c: _Ctx, d: dict, key: str, base: str) -> tuple[Any, str]:
    path = _join(base, key)
    if key not in d:
        c.err(path, "missing")
        return _MISSING, path
    return d[key], path


def _text(c: _Ctx, d: dict, key: str, base: str, *, nullable: bool = False) -> str | None:
    v, p = _get(c, d, key, base)
    if v is _MISSING:
        return None
    if v is None:
        if not nullable:
            c.err(p, "is null, but this field applies; it must be a non-empty string")
        return None
    if not _is_text(v):
        c.err(p, "must be a non-empty string")
        return None
    return v


def _sha(c: _Ctx, d: dict, key: str, base: str) -> str | None:
    v, p = _get(c, d, key, base)
    if v is _MISSING:
        return None
    if v is None:
        c.err(p, "is null, but this hash applies; it must be 64 lowercase hex characters")
        return None
    if not _is_sha(v):
        c.err(p, "must be 64 lowercase hex characters (SHA-256)")
        return None
    return v


def _whole(c: _Ctx, d: dict, key: str, base: str) -> int | None:
    v, p = _get(c, d, key, base)
    if v is _MISSING:
        return None
    if not _is_whole(v):
        c.err(p, "must be a whole number")
        return None
    return v


def _obj(c: _Ctx, d: dict, key: str, base: str) -> dict | None:
    v, p = _get(c, d, key, base)
    return _as_obj(c, v, p)


def _as_obj(c: _Ctx, v: Any, path: str) -> dict | None:
    if v is _MISSING:
        return None
    if not isinstance(v, dict):
        c.err(path, "must be an object" + (" (is null)" if v is None else ""))
        return None
    return v


def _list(c: _Ctx, d: dict, key: str, base: str) -> tuple[list | None, str]:
    v, p = _get(c, d, key, base)
    if v is _MISSING:
        return None, p
    if not isinstance(v, list):
        c.err(p, "must be a list (use [] when empty)" + (" -- is null" if v is None else ""))
        return None, p
    return v, p


# ------------------------------------------------------------------ the pieces


def _check_scripts(c: _Ctx, rec: dict) -> list[str]:
    items, p = _list(c, rec, "scripts", "")
    paths: list[str] = []
    for i, item in enumerate(items or []):
        ip = f"{p}[{i}]"
        o = _as_obj(c, item, ip)
        if o is None:
            continue
        s = _text(c, o, "path", ip)
        _sha(c, o, "sha256", ip)
        if s:
            paths.append(s)
    return paths


def _check_command(c: _Ctx, rec: dict) -> None:
    v, p = _get(c, rec, "command", "")
    if v is _MISSING or _is_text(v):
        return
    if isinstance(v, list) and v and all(_is_text(x) for x in v):
        return
    c.err(p, "must be a non-empty string or a non-empty ordered list of non-empty strings")


def _check_packages(c: _Ctx, rec: dict) -> None:
    v, p = _get(c, rec, "python_packages", "")
    if v is _MISSING:
        return
    if not isinstance(v, dict):
        c.err(p, "must be an object mapping package name to version")
        return
    lowered = {str(k).casefold() for k in v}
    for needed in ("numpy", "pillow"):
        if needed not in lowered:
            c.err(f"{p}.{needed}", "missing (NumPy and Pillow versions are required)")
    for k, ver in v.items():
        if not _is_text(k) or not _is_text(ver):
            c.err(f"{p}.{k}", "name and version must be non-empty strings")


def _check_seeds(c: _Ctx, rec: dict) -> None:
    items, p = _list(c, rec, "seeds", "")
    for i, s in enumerate(items or []):
        if not _is_whole(s):
            c.err(f"{p}[{i}]", "must be a whole number (bool and float are refused)")


def _check_direct_references(c: _Ctx, rec: dict) -> None:
    items, p = _list(c, rec, "direct_references", "")
    for i, item in enumerate(items or []):
        ip = f"{p}[{i}]"
        o = _as_obj(c, item, ip)
        if o is None:
            continue
        _text(c, o, "source_url", ip)
        lic, lp = _get(c, o, "license", ip)
        if lic is not _MISSING and lic != "MIT":
            c.err(lp, f"must be exactly 'MIT' (got {lic!r}); direct references are MIT only")
        _text(c, o, "license_text_path", ip)
        s = _sha(c, o, "sha256", ip)
        if s == MATERIAL_SHEET_SHA256:
            c.err(
                f"{ip}.sha256",
                "the material sheet is an SDXL picture, never an MIT direct reference "
                "(shape, motion or otherwise); it may only be the home palette's colour source",
            )
        elif s:
            c.direct_shas.add(s)


def _enter(c: _Ctx, rec: dict, path: str, anc_ids: tuple, anc_shas: tuple, depth: int) -> bool:
    """Guard shared by every nested record. False means: stop descending."""
    if depth > MAX_DEPTH:
        c.err(path, f"nested deeper than {MAX_DEPTH} levels; chain is refused")
        return False
    sha = rec.get("sha256")
    if id(rec) in anc_ids or (_is_sha(sha) and sha in anc_shas):
        c.err(path, "record contains itself (an image appears inside its own chain of inputs)")
        return False
    return True


def _check_base_model(c: _Ctx, d: dict, base: str) -> None:
    bm = _obj(c, d, "base_model", base)
    if bm is None:
        return
    bp = _join(base, "base_model")
    name = _text(c, bm, "name", bp)
    lic = _text(c, bm, "license", bp)
    sha = _sha(c, bm, "sha256", bp)
    if name and name != SDXL_BASE["name"]:
        c.err(f"{bp}.name", f"{name!r} is not listed in DL-33 (supported: SDXL base 1.0)")
    if lic and lic != SDXL_BASE["license"]:
        c.err(f"{bp}.license", f"must be {SDXL_BASE['license']!r} for SDXL base 1.0")
    if sha and sha != SDXL_BASE["sha256"]:
        c.err(f"{bp}.sha256", "is not the SHA-256 of SDXL base 1.0")


def _check_other_models(c: _Ctx, d: dict, base: str) -> None:
    items, p = _list(c, d, "other_models", base)
    for i, item in enumerate(items or []):
        ip = f"{p}[{i}]"
        o = _as_obj(c, item, ip)
        if o is None:
            continue
        name = _text(c, o, "name", ip)
        source = _text(c, o, "source", ip)
        lic = _text(c, o, "license", ip)
        sha = _sha(c, o, "sha256", ip)
        if sha is None:
            continue
        entry = ACCEPTED_OTHER_MODELS.get(sha)
        if entry is None:
            c.err(ip, "sha256 is not a model DL-33 lists (only the two IP-Adapter files)")
            continue
        if name is not None and name != entry["name"]:
            c.err(f"{ip}.name", f"does not match the DL-33 entry for this sha256 ({entry['name']})")
        if source is not None and source not in entry["source"]:
            c.err(f"{ip}.source", "does not match the DL-33 source for this sha256")
        if lic is not None and lic not in entry["license"]:
            c.err(f"{ip}.license", "does not match the DL-33 licence for this sha256")


def _check_lora(c: _Ctx, d: dict, base: str, top: bool, sha: str | None) -> None:
    v, p = _get(c, d, "lora", base)
    if v is _MISSING:
        return
    if v is None:
        if top and sha == MATERIAL_SHEET_SHA256 and c.material_null_lora_ok:
            return
        c.err(
            p,
            "null: a generated reference needs the project LoRA (only the material sheet, "
            "as the colour source of the Signal Tower home palette, may have none)",
        )
        return
    o = _as_obj(c, v, p)
    if o is None:
        return
    _text(c, o, "path", p)
    s = _sha(c, o, "sha256", p)
    if sha == MATERIAL_SHEET_SHA256:
        c.err(p, "the material sheet was made with no LoRA; it may not be given one")
    if s:
        c.loras.add(s)


def _is_layout_drawing(item: Any) -> bool:
    rec = item.get("record") if isinstance(item, dict) else None
    return (
        isinstance(rec, dict)
        and rec.get("kind") == "drawing"
        and rec.get("script") == MATERIAL_LAYOUT_SCRIPT
    )


def _check_generated(
    c: _Ctx, d: Any, path: str, *, top: bool, anc_ids: tuple, anc_shas: tuple, depth: int
) -> None:
    o = _as_obj(c, d, path)
    if o is None or not _enter(c, o, path, anc_ids, anc_shas, depth):
        return
    _text(c, o, "path", path)
    sha = _sha(c, o, "sha256", path)
    _text(c, o, "comfyui_version", path)
    _text(c, o, "workflow_path", path)
    _sha(c, o, "workflow_sha256", path)
    _text(c, o, "prompt", path)
    _whole(c, o, "seed", path)
    _check_base_model(c, o, path)
    _check_lora(c, o, path, top, sha)
    _check_other_models(c, o, path)
    items, p = _list(c, o, "input_images", path)
    if sha == MATERIAL_SHEET_SHA256 and top:
        if not c.material_null_lora_ok:
            c.err(
                f"{path}.sha256",
                "the material sheet is allowed only as the colour source of the Signal Tower "
                "home palette (named by the palette source, file "
                "assets/final/palette/home_palette.json)",
            )
        if items is not None and not any(_is_layout_drawing(i) for i in items):
            c.err(
                p,
                "the material sheet was made from a layout drawing; input_images must hold "
                f"that drawing, with script exactly {MATERIAL_LAYOUT_SCRIPT}",
            )
    ids = (*anc_ids, id(o))
    shas = (*anc_shas, sha) if sha else anc_shas
    for i, item in enumerate(items or []):
        _check_input_image(c, item, f"{p}[{i}]", True, ids, shas, depth + 1)


def _check_drawing(
    c: _Ctx, d: Any, path: str, *, anc_ids: tuple, anc_shas: tuple, depth: int
) -> None:
    o = _as_obj(c, d, path)
    if o is None or not _enter(c, o, path, anc_ids, anc_shas, depth):
        return
    _text(c, o, "path", path)
    sha = _sha(c, o, "sha256", path)
    if sha == MATERIAL_SHEET_SHA256:
        c.err(
            f"{path}.sha256",
            "the material sheet is an SDXL picture, never a project drawing",
        )
    named = False
    for key in ("author", "script"):
        v = o.get(key)
        if v is None:
            continue
        if _is_text(v):
            named = True
        else:
            c.err(_join(path, key), "must be a non-empty string (or absent/null)")
    if not named:
        c.err(_join(path, "author"), "author or script is required (neither is set)")
        c.err(_join(path, "script"), "author or script is required (neither is set)")
    items, p = _list(c, o, "based_on", path)
    ids = (*anc_ids, id(o))
    shas = (*anc_shas, sha) if sha else anc_shas
    for i, item in enumerate(items or []):
        _check_input_image(c, item, f"{p}[{i}]", False, ids, shas, depth + 1)


def _check_input_image(
    c: _Ctx, d: Any, path: str, needs_workflow_input: bool, anc_ids: tuple, anc_shas: tuple,
    depth: int,
) -> None:
    o = _as_obj(c, d, path)
    if o is None:
        return
    outer = _sha(c, o, "sha256", path)
    if needs_workflow_input:
        _text(c, o, "workflow_input", path)
    rec_v, rp = _get(c, o, "record", path)
    if rec_v is _MISSING:
        return
    rec = _as_obj(c, rec_v, rp)
    if rec is None:
        return
    kind, kp = _get(c, rec, "kind", rp)
    if kind is _MISSING:
        return
    if kind not in _KINDS:
        c.err(kp, f"must be one of {', '.join(_KINDS)}")
        return
    inner = rec.get("sha256")
    if outer and _is_sha(inner) and outer != inner:
        c.err(path, "sha256 differs from the sha256 in its record")
    if MATERIAL_SHEET_SHA256 in (outer, inner):
        c.err(
            path,
            "the material sheet may only be the colour source of the home palette, "
            "never an input image or a base for another image",
        )
    if kind == "generated":
        _check_generated(c, rec, rp, top=False, anc_ids=anc_ids, anc_shas=anc_shas, depth=depth)
    elif kind == "drawing":
        _check_drawing(c, rec, rp, anc_ids=anc_ids, anc_shas=anc_shas, depth=depth)
    else:
        if not _enter(c, rec, rp, anc_ids, anc_shas, depth):
            return
        for key in rec:
            if key not in ("kind", "sha256"):
                c.err(
                    _join(rp, str(key)),
                    "a picture record holds only kind and sha256; its licence is on the "
                    "matching direct_references entry",
                )
        s = _sha(c, rec, "sha256", rp)
        if s and s not in c.direct_shas:
            c.err(
                f"{rp}.sha256",
                "picture is not accepted: it is not a listed MIT direct reference",
            )


def _check_lora_training(c: _Ctx, rec: dict) -> None:
    items, p = _list(c, rec, "lora_training", "")
    if items is None:
        return
    seen: set[str] = set()
    for i, item in enumerate(items):
        ip = f"{p}[{i}]"
        o = _as_obj(c, item, ip)
        if o is None:
            continue
        s = _sha(c, o, "lora_sha256", ip)
        _text(c, o, "manifest_path", ip)
        _sha(c, o, "manifest_sha256", ip)
        if s is None:
            continue
        if s in seen:
            c.err(ip, f"duplicate training entry for LoRA {s}")
        elif s not in c.loras:
            c.err(ip, f"training entry for LoRA {s}, which no reference in this record uses")
        seen.add(s)
    for s in sorted(c.loras - seen):
        c.err(p, f"no training entry for LoRA {s}")


def _check_motion_source(c: _Ctx, rec: dict, script_paths: list[str]) -> None:
    v, p = _get(c, rec, "motion_source", "")
    if v is _MISSING or v is None:
        return
    o = _as_obj(c, v, p)
    if o is None:
        return
    kind, kp = _get(c, o, "kind", p)
    if kind is _MISSING:
        return
    if kind == "project":
        s = _text(c, o, "script", p)
        generator = rec.get("generator")
        if s and s != generator and s not in script_paths:
            c.err(f"{p}.script", "must be the generator or one of the listed scripts")
    elif kind == "reference":
        s = _sha(c, o, "sha256", p)
        if s and s not in c.direct_shas:
            c.err(f"{p}.sha256", "must name a listed direct reference (MIT)")
    else:
        c.err(kp, "must be 'project' or 'reference'")


def _check_palette(c: _Ctx, rec: dict) -> None:
    ps = _obj(c, rec, "palette_source", "")
    if ps is not None:
        _text(c, ps, "file", "palette_source")
        taken = _sha(c, ps, "taken_from", "palette_source")
        _text(c, ps, "world", "palette_source")
        if taken and taken not in c.direct_shas | c.top_generated_shas | c.drawing_shas:
            c.err(
                "palette_source.taken_from",
                "is not the sha256 of a listed reference or project drawing",
            )
        if taken == MATERIAL_SHEET_SHA256:
            if ps.get("file") != HOME_PALETTE_FILE:
                c.err(
                    "palette_source.file",
                    f"must be exactly {HOME_PALETTE_FILE!r} when taken from the material sheet",
                )
            world = ps.get("world")
            if not (isinstance(world, str) and world.strip().casefold() == "signal tower"):
                c.err("palette_source.world", "must be Signal Tower for the material sheet")
    st = _obj(c, rec, "palette_status", "")
    if st is not None:
        v, p = _get(c, st, "status", "palette_status")
        if v is not _MISSING and v not in ("final", "alternative"):
            c.err(p, "must be 'final' or 'alternative'")
        _text(c, st, "decided_by", "palette_status")
    v, p = _get(c, rec, "palette_exception", "")
    if v is _MISSING or v is None:
        return
    ex = _as_obj(c, v, p)
    if ex is None:
        return
    _text(c, ex, "colour", p)
    iv, ip = _get(c, ex, "index", p)
    if iv is not _MISSING and iv is not None and (not _is_whole(iv) or iv < 0):
        c.err(ip, "must be a whole number >= 0, or null for an unindexed image")
    _text(c, ex, "use", p)
    status = _text(c, ex, "status", p)
    allowed_by = _text(c, ex, "allowed_by", p, nullable=True) if "allowed_by" in ex else None
    if "allowed_by" not in ex:
        c.err(f"{p}.allowed_by", "missing")
    elif ex["allowed_by"] is None and status is not None and status != "undecided":
        c.err(f"{p}.allowed_by", "null is only valid while the status is 'undecided'")
    elif allowed_by is not None and status == "undecided":
        c.err(f"{p}.allowed_by", "an undecided exception has no allowing entry yet (null)")


def _check_projects_drawings(c: _Ctx, rec: dict) -> None:
    items, p = _list(c, rec, "project_drawings", "")
    for i, item in enumerate(items or []):
        _check_drawing(c, item, f"{p}[{i}]", anc_ids=(), anc_shas=(), depth=1)


def _check_character(c: _Ctx, rec: dict, rel_path: Path | str | None) -> None:
    if rel_path is None:
        return
    parts = PurePosixPath(str(rel_path).replace("\\", "/")).parts
    # character.asset_class is relative to assets/final/; a sweep rooted at
    # assets/ yields "final/character/...", so drop that leading segment.
    if parts and parts[0] == "final":
        parts = parts[1:]
    if len(parts) < 2 or parts[0] != "character":
        return
    for key in CHARACTER_FIELDS:
        if key not in rec:
            c.err(key, "missing (required for character-class sheets)")
        elif rec[key] is None:
            c.err(key, "is null, but this field applies to character-class sheets")


# ---------------------------------------------------------------------- driver


def _validate(rec: dict, rel_path: Path | str | None) -> list[tuple[str, str]]:
    c = _Ctx()

    mh = rec.get("model_hash")
    if mh is not None:
        c.err("model_hash", "must be absent or null on a Blender record, never a made-up value")
    origin, op = _get(c, rec, "origin", "")
    if origin is not _MISSING and origin != "blender":
        c.err(op, f"must be exactly 'blender' (got {origin!r})")

    _text(c, rec, "blender_version", "")
    bh = _text(c, rec, "blender_build_hash", "")
    if bh and _is_sha(bh):
        c.err("blender_build_hash", "is SHA-256 shaped; it must be Blender's own build id")
    _sha(c, rec, "blender_archive_sha256", "")
    _text(c, rec, "generator", "")
    _sha(c, rec, "generator_hash", "")
    script_paths = _check_scripts(c, rec)
    _check_command(c, rec)
    _check_packages(c, rec)
    _check_seeds(c, rec)
    _check_direct_references(c, rec)

    refs = rec.get("generated_references")
    if isinstance(refs, list):
        for r in refs:
            s = r.get("sha256") if isinstance(r, dict) else None
            if _is_sha(s):
                c.top_generated_shas.add(s)
    ps = rec.get("palette_source")
    if isinstance(ps, dict):
        world = ps.get("world")
        c.material_null_lora_ok = (
            ps.get("taken_from") == MATERIAL_SHEET_SHA256
            and isinstance(world, str)
            and world.strip().casefold() == "signal tower"
            and ps.get("file") == HOME_PALETTE_FILE
        )
    drawings = rec.get("project_drawings")
    if isinstance(drawings, list):
        for d in drawings:
            s = d.get("sha256") if isinstance(d, dict) else None
            if _is_sha(s) and s != MATERIAL_SHEET_SHA256:
                c.drawing_shas.add(s)
    items, p = _list(c, rec, "generated_references", "")
    for i, item in enumerate(items or []):
        _check_generated(c, item, f"{p}[{i}]", top=True, anc_ids=(), anc_shas=(), depth=1)

    # Walk project drawings before judging lora_training: a LoRA reached only
    # through project_drawings[].based_on must count as used.
    _check_projects_drawings(c, rec)
    _check_lora_training(c, rec)
    _check_motion_source(c, rec, script_paths)
    if rec.get("motion_class") is not None and "motion_source" in rec:
        if rec["motion_source"] is None:
            c.err("motion_source", "is null, but motion_class is set; it needs a motion source")
    _check_palette(c, rec)
    _sha(c, rec, "palette_sha256", "")
    _sha(c, rec, "output_sha256", "")
    _text(c, rec, "run_id", "", nullable=True)
    note = _text(c, rec, "note", "")
    if note is None:
        for key in ("run_id", "motion_source", "palette_exception"):
            if key in rec and rec[key] is None:
                c.err(key, "null needs the reason it does not apply in a non-empty note")
    _check_character(c, rec, rel_path)
    return c.errors


def check_blender_provenance(provenance: Any, rel_path: Path | str | None = None) -> CheckResult:
    """Check a Blender provenance record against DL-33 "Provenance".

    Args:
        provenance: the record loaded from a ``.provenance.json`` sidecar.
            Anything that is not a JSON object fails (it never raises).
        rel_path: the sidecar's path relative to the swept root. When its
            asset class is ``character``, the four character-gate fields are
            required (their values are judged by the character gate, not here).

    Returns:
        ``CheckResult`` that passes iff there are no problems. Every problem
        names its field, e.g. ``generated_references[0].base_model.sha256``.
    """
    if not isinstance(provenance, dict):
        return CheckResult(
            check=CHECK_NAME,
            passed=False,
            reason=f"provenance record must be a JSON object, got {type(provenance).__name__}",
            details={"errors": [{"field": "", "message": "not an object"}]},
        )
    errors = _validate(provenance, rel_path)
    if errors:
        n = len(errors)
        body = "; ".join(f"{f}: {m}" for f, m in errors)
        return CheckResult(
            check=CHECK_NAME,
            passed=False,
            reason=f"blender record fails DL-33 provenance ({n} problem{'s' * (n != 1)}): {body}",
            details={"errors": [{"field": f, "message": m} for f, m in errors]},
        )
    return CheckResult(
        check=CHECK_NAME,
        passed=True,
        reason="blender record is complete (DL-33 provenance)",
        details={},
    )

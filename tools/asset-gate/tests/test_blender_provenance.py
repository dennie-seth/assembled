"""Blender provenance record gate tests (T-0476, DL-33 "Provenance").

A Blender record has ``origin == "blender"`` and carries no made-up top-level
``model_hash``. These tests use small made-up records only -- no Blender art,
and no file named by a record is read or hashed (that is the next card).
"""

# ruff: noqa: E501  -- fixture records are clearer on one line each

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from asset_gate.blender_provenance import check_blender_provenance, is_blender_record
from asset_gate.provenance import (
    check_provenance_model_hash,
    sweep_provenance_model_hash,
)


def h(ch: str) -> str:
    return ch * 64


MATERIAL = "9660a2c64d5695cb8657c76cd4e29fb0fc4c992435140047f8b0dca910036460"
SDXL_SHA = "31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b"
IPA = {
    "name": "ip-adapter-plus_sdxl_vit-h.safetensors",
    "source": "h94/IP-Adapter",
    "license": "Apache-2.0",
    "sha256": "3f5062b8400c94b7159665b21ba5c62acdcd7682262743d7f2aefedef00e6581",
}
CLIP = {
    "name": "CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors",
    "source": "h94/IP-Adapter",
    "license": "Apache-2.0",
    "sha256": "6ca9667da1ca9e0b0f75e46bb030f7e011f44f86cbfb8d5a36590fcd7507b030",
}


def base_model() -> dict:
    return {"name": "sd_xl_base_1.0.safetensors", "license": "OpenRAIL++-M", "sha256": SDXL_SHA}


def gen_ref(ch: str, lora_ch: str | None, inputs: list | None = None) -> dict:
    return {
        "path": f"assets/src/ref/{ch}.png",
        "sha256": h(ch),
        "comfyui_version": "0.29.0",
        "workflow_path": "assets/src/wf/ref.json",
        "workflow_sha256": h("e"),
        "prompt": "a plain grey wall",
        "seed": 7,
        "base_model": base_model(),
        "lora": None if lora_ch is None else {"path": f"loras/{lora_ch}.safetensors", "sha256": h(lora_ch)},
        "other_models": [dict(IPA)],
        "input_images": inputs if inputs is not None else [],
    }


def valid_record() -> dict:
    nested_gen = gen_ref("4", "5")
    nested_gen["kind"] = "generated"
    drawing = {
        "kind": "drawing",
        "path": "assets/src/draw/layout.png",
        "sha256": h("6"),
        "script": "tools/draw.py",
        "based_on": [{"sha256": h("a"), "record": {"kind": "picture", "sha256": h("a")}}],
    }
    top = gen_ref(
        "1",
        "2",
        [
            {"sha256": h("4"), "workflow_input": "in_a.png", "record": nested_gen},
            {"sha256": h("6"), "workflow_input": "in_b.png", "record": drawing},
            {"sha256": h("a"), "workflow_input": "in_c.png",
             "record": {"kind": "picture", "sha256": h("a")}},
        ],
    )
    return {
        "origin": "blender",
        "blender_version": "4.2.3",
        "blender_build_hash": "a1b2c3d4e5f6",
        "blender_archive_sha256": h("7"),
        "generator": "assets/src/blender/gen_sheet.py",
        "generator_hash": h("8"),
        "scripts": [{"path": "assets/src/blender/util.py", "sha256": h("9")}],
        "command": "blender -b -P assets/src/blender/gen_sheet.py -- --view side --scale 2",
        "python_packages": {"numpy": "2.5.1", "pillow": "12.3.0"},
        "seeds": [0, 42],
        "direct_references": [
            {
                "source_url": "https://example.test/rig",
                "license": "MIT",
                "license_text_path": "assets/src/blender/LICENSE.rig",
                "sha256": h("a"),
            }
        ],
        "generated_references": [top, gen_ref("m", None)],
        "lora_training": [
            {"lora_sha256": h("2"), "manifest_path": "assets/src/lora/m2.json", "manifest_sha256": h("b")},
            {"lora_sha256": h("5"), "manifest_path": "assets/src/lora/m5.json", "manifest_sha256": h("c")},
        ],
        "motion_source": {"kind": "project", "script": "assets/src/blender/gen_sheet.py"},
        "palette_source": {
            "file": "assets/final/palette/home_palette.json",
            "taken_from": MATERIAL,
            "world": "Signal Tower",
        },
        "palette_sha256": h("d"),
        "palette_status": {"status": "final", "decided_by": "Dennie"},
        "palette_exception": {
            "colour": "#7ff0b0",
            "index": 3,
            "use": "lamps",
            "status": "allowed",
            "allowed_by": "DL-35",
        },
        "project_drawings": [
            {
                "path": "assets/src/draw/layout.png",
                "sha256": h("6"),
                "author": "Dennie",
                "based_on": [{"sha256": h("a"), "record": {"kind": "picture", "sha256": h("a")}}],
            }
        ],
        "output_sha256": h("f"),
        "run_id": "T-0001-2026-01-01T00-00-00-000Z",
        "note": "made-up record for tests",
    }


def with_material(rec: dict) -> dict:
    """The valid record's second generated reference is the material sheet."""
    rec["generated_references"][1] = gen_ref("m", None)
    rec["generated_references"][1]["sha256"] = MATERIAL
    return rec


@pytest.fixture
def rec() -> dict:
    return with_material(valid_record())


def fails(record, *names: str, rel_path=None) -> str:
    r = check_blender_provenance(record, rel_path)
    assert not r.passed, "expected a failure"
    for n in names:
        assert n in r.reason, f"{n!r} not named in: {r.reason}"
    return r.reason


def passes(record, rel_path=None):
    r = check_blender_provenance(record, rel_path)
    assert r.passed, r.reason


# ---------------------------------------------------------------- path helpers


def fmt(path: tuple) -> str:
    out = ""
    for p in path:
        out += f"[{p}]" if isinstance(p, int) else (("." if out else "") + p)
    return out


def leaves(node, path=()):
    """Every field path in *node*: containers, then their children; empty
    containers and scalars are leaves too."""
    yield path, node
    if isinstance(node, dict):
        for k, v in node.items():
            yield from leaves(v, (*path, k))
    elif isinstance(node, list):
        for i, v in enumerate(node):
            yield from leaves(v, (*path, i))


def get(node, path):
    for p in path:
        node = node[p]
    return node


def mutated(record, path, value, delete=False):
    r = copy.deepcopy(record)
    parent = get(r, path[:-1])
    if delete:
        del parent[path[-1]]
    else:
        parent[path[-1]] = value
    return r


ALL_PATHS = [p for p, _ in leaves(with_material(valid_record())) if p]
# Paths whose null is legitimate (field genuinely may not apply).
NULL_OK = {
    ("run_id",),
    ("motion_source",),
    ("palette_exception",),
    ("palette_exception", "index"),
    ("generated_references", 1, "lora"),  # the material sheet
}


def ids(paths):
    return [fmt(p) for p in paths]


# ------------------------------------------------------------------- accepting


def test_complete_record_passes(rec):
    passes(rec)


def test_complete_record_passes_through_provenance_model_hash(rec):
    assert check_provenance_model_hash(rec).passed


def test_valid_empty_lists_and_nulls(rec):
    rec["scripts"] = []
    rec["seeds"] = []
    rec["direct_references"] = []
    rec["generated_references"] = [gen_ref("m", None)]
    rec["generated_references"][0]["sha256"] = MATERIAL
    rec["lora_training"] = []
    rec["project_drawings"] = []
    rec["motion_source"] = None
    rec["palette_exception"] = None
    rec["run_id"] = None
    rec["generated_references"][0]["other_models"] = []
    rec["generated_references"][0]["input_images"] = []
    passes(rec)


def test_command_as_ordered_list(rec):
    rec["command"] = ["blender", "-b", "-P", "x.py"]
    passes(rec)
    rec["command"] = []
    fails(rec, "command")
    rec["command"] = ["blender", ""]
    fails(rec, "command")
    rec["command"] = ["blender", 3]
    fails(rec, "command")


def test_both_ip_adapter_files_accepted(rec):
    rec["generated_references"][0]["other_models"] = [dict(IPA), dict(CLIP)]
    passes(rec)


def test_reference_motion_source(rec):
    rec["motion_source"] = {"kind": "reference", "sha256": h("a")}
    passes(rec)
    rec["motion_source"] = {"kind": "reference", "sha256": h("9")}
    fails(rec, "motion_source")


def test_project_motion_source_script_must_be_listed(rec):
    rec["motion_source"] = {"kind": "project", "script": "assets/src/blender/util.py"}
    passes(rec)
    rec["motion_source"] = {"kind": "project", "script": "nowhere.py"}
    fails(rec, "motion_source.script")


def test_drawing_with_script_instead_of_author(rec):
    d = rec["project_drawings"][0]
    del d["author"]
    d["script"] = "tools/draw.py"
    passes(rec)
    d["script"] = None
    fails(rec, "project_drawings[0]")


# ----------------------------------------------------- every field, every level


@pytest.mark.parametrize("path", ALL_PATHS, ids=ids(ALL_PATHS))
def test_missing_key_fails_and_names_field(rec, path):
    if isinstance(path[-1], int):
        pytest.skip("list items are not keys")
    fails(mutated(rec, path, None, delete=True), fmt(path))


@pytest.mark.parametrize("path", ALL_PATHS, ids=ids(ALL_PATHS))
def test_wrong_type_fails_and_names_field(rec, path):
    original = get(rec, path)
    bad = "x" if isinstance(original, int) and not isinstance(original, bool) else 12345
    fails(mutated(rec, path, bad), fmt(path))


@pytest.mark.parametrize("path", ALL_PATHS, ids=ids(ALL_PATHS))
def test_empty_string_fails_where_text_expected(rec, path):
    original = get(rec, path)
    if not isinstance(original, str):
        pytest.skip("not a text field")
    fails(mutated(rec, path, ""), fmt(path))


@pytest.mark.parametrize("path", ALL_PATHS, ids=ids(ALL_PATHS))
def test_unjustified_null_fails_even_with_note(rec, path):
    if path in NULL_OK or get(rec, path) is None:
        pytest.skip("null is legitimate or already the value")
    rec["note"] = "this field does not apply"
    fails(mutated(rec, path, None), fmt(path))


@pytest.mark.parametrize("path", sorted(NULL_OK - {("generated_references", 1, "lora")}))
def test_legitimate_nulls_pass_with_a_note(rec, path):
    rec["note"] = "does not apply: no motion, no exception, no board run"
    passes(mutated(rec, path, None))


@pytest.mark.parametrize("key", ["run_id", "motion_source", "palette_exception"])
def test_legitimate_null_needs_a_note(rec, key):
    r = mutated(rec, (key,), None)
    r["note"] = ""
    fails(r, "note")
    del r["note"]
    fails(r, "note")


@pytest.mark.parametrize(
    "path", [("scripts",), ("seeds",), ("project_drawings",),
             ("generated_references", 0, "other_models")],
)
def test_empty_lists_are_valid_where_permitted(rec, path):
    passes(mutated(rec, path, []))


def test_empty_lora_training_fails_while_loras_are_used(rec):
    fails(mutated(rec, ("lora_training",), []), "lora_training")


def test_empty_generated_references_fails_when_palette_source_needs_one(rec):
    fails(mutated(rec, ("generated_references",), []), "palette_source.taken_from")


def test_empty_direct_references_leaves_picture_unaccepted(rec):
    fails(mutated(rec, ("direct_references",), []), "input_images[2]")


def test_python_packages_need_numpy_and_pillow(rec):
    for gone in ("numpy", "pillow"):
        r = copy.deepcopy(rec)
        del r["python_packages"][gone]
        fails(r, "python_packages")
    r = copy.deepcopy(rec)
    r["python_packages"] = {"NumPy": "2.5.1", "Pillow": "12.3.0", "scipy": "1.18.0"}
    passes(r)
    r["python_packages"]["scipy"] = ""
    fails(r, "python_packages.scipy")


def test_blender_build_hash_is_not_a_sha256(rec):
    rec["blender_build_hash"] = h("a")
    fails(rec, "blender_build_hash")


@pytest.mark.parametrize(
    "key", ["blender_archive_sha256", "generator_hash", "palette_sha256", "output_sha256"]
)
@pytest.mark.parametrize("bad", ["A" * 64, "a" * 63, "a" * 65, "g" * 64, " " + "a" * 63])
def test_sha256_fields_are_64_lowercase_hex(rec, key, bad):
    rec[key] = bad
    fails(rec, key)


# --------------------------------------------------------------------- seeds


def test_seed_bool_rejected_zero_accepted(rec):
    rec["seeds"] = [True]
    fails(rec, "seeds[0]")
    rec["seeds"] = [0]
    passes(rec)
    rec["seeds"] = [1.0]
    fails(rec, "seeds[0]")
    rec = with_material(valid_record())
    rec["generated_references"][0]["seed"] = True
    fails(rec, "generated_references[0].seed")
    rec["generated_references"][0]["seed"] = 0
    passes(rec)


# ----------------------------------------------------------- model_hash and DL-33


def test_non_null_model_hash_fails(rec):
    rec["model_hash"] = h("a")
    fails(rec, "model_hash")
    rec["model_hash"] = ""
    fails(rec, "model_hash")
    rec["model_hash"] = None
    passes(rec)


def test_direct_reference_must_be_mit(rec):
    for lic in ("CC0", "CC-BY", "CC-BY-4.0", "CC0-1.0", "mit", "Apache-2.0", ""):
        rec["direct_references"][0]["license"] = lic
        fails(rec, "direct_references[0].license")


# ------------------------------------------------------------ generated references


def test_generated_reference_without_lora_fails(rec):
    rec["generated_references"][0]["lora"] = None
    fails(rec, "generated_references[0].lora")


def test_material_sheet_without_lora_ok_only_as_home_palette_source(rec):
    passes(rec)
    rec["palette_source"]["taken_from"] = h("a")
    fails(rec, "generated_references[1].lora")


def test_material_sheet_without_lora_needs_signal_tower_home_palette(rec):
    rec["palette_source"]["world"] = "Other Tower"
    fails(rec, "generated_references[1].lora")
    rec = with_material(valid_record())
    rec["palette_source"]["file"] = "assets/final/palette/other.json"
    fails(rec, "generated_references[1].lora")


def test_material_sheet_as_input_image_fails(rec):
    nested = gen_ref("m", None)
    nested["kind"] = "generated"
    nested["sha256"] = MATERIAL
    rec["generated_references"][0]["input_images"].append(
        {"sha256": MATERIAL, "workflow_input": "m.png", "record": nested}
    )
    fails(rec, "input_images[3]")


def test_material_sheet_as_picture_or_drawing_base_fails(rec):
    rec["generated_references"][0]["input_images"].append(
        {"sha256": MATERIAL, "workflow_input": "m.png",
         "record": {"kind": "picture", "sha256": MATERIAL}}
    )
    fails(rec, "input_images[3]")
    rec = with_material(valid_record())
    rec["project_drawings"][0]["based_on"].append(
        {"sha256": MATERIAL, "record": {"kind": "picture", "sha256": MATERIAL}}
    )
    fails(rec, "project_drawings[0].based_on[1]")


def test_material_sheet_as_motion_or_shape_reference_fails(rec):
    rec["motion_source"] = {"kind": "reference", "sha256": MATERIAL}
    fails(rec, "motion_source")


def _material_direct(rec):
    rec["direct_references"].append(
        {"source_url": "u", "license": "MIT", "license_text_path": "p", "sha256": MATERIAL}
    )


def test_material_sheet_listed_as_direct_reference_fails(rec):
    _material_direct(rec)
    fails(rec, "direct_references[")


def test_material_sheet_as_listed_motion_reference_fails(rec):
    _material_direct(rec)
    rec["motion_source"] = {"kind": "reference", "sha256": MATERIAL}
    fails(rec, "motion_source")


def test_drawing_with_empty_based_on_is_accepted(rec):
    for img in rec["generated_references"][0]["input_images"]:
        if img["record"]["kind"] == "drawing":
            img["record"]["based_on"] = []
    passes(rec)


def test_base_model_must_be_sdxl_base_1_0(rec):
    bm = rec["generated_references"][0]["base_model"]
    bm["name"] = "sd_xl_refiner_1.0.safetensors"
    fails(rec, "generated_references[0].base_model.name")
    bm["name"] = "sd_xl_base_1.0.safetensors"
    bm["sha256"] = h("a")
    fails(rec, "generated_references[0].base_model.sha256")
    bm["sha256"] = SDXL_SHA
    bm["license"] = "MIT"
    fails(rec, "generated_references[0].base_model.license")


def test_unlisted_other_model_fails(rec):
    rec["generated_references"][0]["other_models"] = [
        {"name": "controlnet.safetensors", "source": "h94/IP-Adapter",
         "license": "Apache-2.0", "sha256": h("a")}
    ]
    fails(rec, "generated_references[0].other_models[0]")


@pytest.mark.parametrize("field,value", [("name", "other.safetensors"), ("source", "somewhere/else"),
                                          ("license", "MIT")])
@pytest.mark.parametrize("model", [IPA, CLIP])
def test_listed_sha_with_another_name_source_or_license_fails(rec, model, field, value):
    m = dict(model)
    m[field] = value
    rec["generated_references"][0]["other_models"] = [m]
    fails(rec, f"generated_references[0].other_models[0].{field}")


def test_ip_adapter_name_with_clip_sha_fails(rec):
    m = dict(IPA)
    m["sha256"] = CLIP["sha256"]
    rec["generated_references"][0]["other_models"] = [m]
    fails(rec, "generated_references[0].other_models[0]")


# ------------------------------------------------------------------ input images


def test_input_image_hash_must_equal_record_hash(rec):
    rec["generated_references"][0]["input_images"][2]["record"]["sha256"] = h("9")
    fails(rec, "generated_references[0].input_images[2]")


def test_nested_input_image_hash_mismatch_fails(rec):
    nested = rec["generated_references"][0]["input_images"][0]["record"]
    nested["input_images"] = [
        {"sha256": h("a"), "workflow_input": "z.png", "record": {"kind": "picture", "sha256": h("b")}}
    ]
    fails(rec, "input_images[0].record.input_images[0]")


def test_unaccepted_picture_fails_at_every_level(rec):
    rec["generated_references"][0]["input_images"][2] = {
        "sha256": h("9"), "workflow_input": "c.png", "record": {"kind": "picture", "sha256": h("9")}}
    fails(rec, "generated_references[0].input_images[2]")
    rec = with_material(valid_record())
    nested = rec["generated_references"][0]["input_images"][0]["record"]
    nested["input_images"] = [
        {"sha256": h("9"), "workflow_input": "z.png", "record": {"kind": "picture", "sha256": h("9")}}
    ]
    fails(rec, "input_images[0].record.input_images[0]")


def test_unaccepted_picture_below_a_drawing_fails(rec):
    rec["project_drawings"][0]["based_on"][0] = {
        "sha256": h("9"), "record": {"kind": "picture", "sha256": h("9")}}
    fails(rec, "project_drawings[0].based_on[0]")
    rec = with_material(valid_record())
    rec["generated_references"][0]["input_images"][1]["record"]["based_on"][0] = {
        "sha256": h("9"), "record": {"kind": "picture", "sha256": h("9")}}
    fails(rec, "input_images[1].record.based_on[0]")


def test_missing_record_fails_at_each_level(rec):
    del rec["generated_references"][0]["input_images"][1]["record"]
    fails(rec, "generated_references[0].input_images[1].record")
    rec = with_material(valid_record())
    del rec["generated_references"][0]["input_images"][0]["record"]["input_images"]
    fails(rec, "input_images[0].record.input_images")


def test_unknown_record_kind_fails(rec):
    rec["generated_references"][0]["input_images"][2]["record"]["kind"] = "photo"
    fails(rec, "generated_references[0].input_images[2].record.kind")


def test_deeply_nested_chain_to_a_prompt_passes(rec):
    node = gen_ref("c", "5")
    node["kind"] = "generated"
    for ch in "def0":
        parent = gen_ref(ch, "5", [{"sha256": node["sha256"], "workflow_input": "i.png", "record": node}])
        parent["kind"] = "generated"
        node = parent
    rec["generated_references"][0]["input_images"].append(
        {"sha256": node["sha256"], "workflow_input": "deep.png", "record": node}
    )
    passes(rec)


def test_self_containing_record_fails_without_recursion_error(rec):
    nested = gen_ref("4", "5")
    nested["kind"] = "generated"
    nested["input_images"] = [{"sha256": h("4"), "workflow_input": "s.png", "record": nested}]
    rec["generated_references"][0]["input_images"][0] = {
        "sha256": h("4"), "workflow_input": "s.png", "record": nested}
    r = check_blender_provenance(rec)
    assert not r.passed
    assert "contain" in r.reason


def test_same_image_repeated_down_a_chain_fails(rec):
    inner = gen_ref("4", "5")
    inner["kind"] = "generated"
    middle = gen_ref("3", "5", [{"sha256": h("4"), "workflow_input": "i.png", "record": inner}])
    middle["kind"] = "generated"
    outer = gen_ref("4", "5", [{"sha256": h("3"), "workflow_input": "i.png", "record": middle}])
    outer["kind"] = "generated"
    rec["generated_references"][0]["input_images"][0] = {
        "sha256": h("4"), "workflow_input": "i.png", "record": outer}
    r = check_blender_provenance(rec)
    assert not r.passed
    assert "contain" in r.reason


def test_absurdly_deep_chain_fails_not_crashes(rec):
    node = gen_ref("c", "5")
    node["kind"] = "generated"
    for i in range(3000):
        parent = gen_ref("c", "5", [{"sha256": node["sha256"], "workflow_input": "i", "record": node}])
        parent["kind"] = "generated"
        parent["sha256"] = f"{i:064x}"
        parent["input_images"][0]["sha256"] = node["sha256"]
        node = parent
    rec["generated_references"][0]["input_images"].append(
        {"sha256": node["sha256"], "workflow_input": "d", "record": node})
    assert not check_blender_provenance(rec).passed


# -------------------------------------------------------------------- lora_training


def test_lora_without_training_entry_fails(rec):
    rec["lora_training"] = [e for e in rec["lora_training"] if e["lora_sha256"] != h("2")]
    fails(rec, "lora_training", h("2"))


def test_lora_used_only_by_a_nested_image_needs_training_entry(rec):
    rec["lora_training"] = [e for e in rec["lora_training"] if e["lora_sha256"] != h("5")]
    fails(rec, "lora_training", h("5"))


def test_training_entry_for_unused_lora_fails(rec):
    rec["lora_training"].append(
        {"lora_sha256": h("9"), "manifest_path": "m.json", "manifest_sha256": h("b")})
    fails(rec, "lora_training[2]")


def test_duplicate_training_entry_fails(rec):
    rec["lora_training"].append(dict(rec["lora_training"][0]))
    fails(rec, "lora_training[2]")


# ------------------------------------------------------------------- palette fields


def test_palette_taken_from_must_be_a_listed_reference(rec):
    rec["palette_source"]["taken_from"] = h("9")
    fails(rec, "palette_source.taken_from")
    rec["palette_source"]["taken_from"] = h("a")  # a listed direct reference
    r = check_blender_provenance(rec)
    assert "palette_source.taken_from" not in r.reason


def test_palette_status_values(rec):
    rec["palette_status"]["status"] = "alternative"
    passes(rec)
    rec["palette_status"]["status"] = "maybe"
    fails(rec, "palette_status.status")


def test_palette_exception_null_rules(rec):
    rec["palette_exception"].update(status="undecided", allowed_by=None)
    passes(rec)
    rec["palette_exception"].update(status="allowed", allowed_by=None)
    fails(rec, "palette_exception.allowed_by")
    rec["palette_exception"].update(status="undecided", allowed_by="DL-35")
    fails(rec, "palette_exception.allowed_by")


def test_palette_exception_index_is_whole_number(rec):
    rec["palette_exception"]["index"] = True
    fails(rec, "palette_exception.index")
    rec["palette_exception"]["index"] = 0
    passes(rec)
    rec["palette_exception"]["index"] = -1
    fails(rec, "palette_exception.index")


# --------------------------------------------------------------- character sheets

CHAR_FIELDS = ["motion_class", "frame_delta_range", "arm_c_benchmark", "beats_arm_c_benchmark"]
CHAR_PATH = "character/player_walk_sheet.provenance.json"


def with_char(rec: dict) -> dict:
    rec.update(motion_class="walk", frame_delta_range=[0.1, 0.2], arm_c_benchmark=0.3,
               beats_arm_c_benchmark=False)
    return rec


def test_character_path_needs_the_four_fields(rec):
    fails(rec, *CHAR_FIELDS, rel_path=CHAR_PATH)
    passes(with_char(rec), rel_path=CHAR_PATH)


@pytest.mark.parametrize("field", CHAR_FIELDS)
def test_character_field_missing_or_null_fails(rec, field):
    r = with_char(rec)
    r[field] = None
    fails(r, field, rel_path=CHAR_PATH)
    del r[field]
    fails(r, field, rel_path=CHAR_PATH)


def test_character_values_are_not_judged_here(rec):
    r = with_char(rec)
    r["beats_arm_c_benchmark"] = False
    r["frame_delta_range"] = [0.0, 99.0]
    passes(r, rel_path=CHAR_PATH)


def test_non_character_path_does_not_need_them(rec):
    passes(rec, rel_path="props/signal_tower/crate.provenance.json")
    passes(rec, rel_path="crate.provenance.json")


# ------------------------------------------------------------------------ routing


@pytest.mark.parametrize("origin", ["Blender", " blender", "BLENDER", "blender ", "blendr", "bender",
                                    "blenderr", "blnder", "bl3nder"])
@pytest.mark.parametrize("with_hash", [True, False])
def test_misspelt_or_recased_origin_is_refused(origin, with_hash):
    prov = {"origin": origin, "model": "m", "license": "x", "prompt": "p", "seed": 1}
    if with_hash:
        prov["model_hash"] = h("a")
    assert is_blender_record(prov)
    assert not check_provenance_model_hash(prov).passed


def test_blender_fields_without_valid_origin_refused_even_with_model_hash():
    prov = {"blender_version": "4.2.3", "model_hash": h("a")}
    assert not check_provenance_model_hash(prov).passed
    prov["origin"] = None
    assert not check_provenance_model_hash(prov).passed
    prov["origin"] = "diffusion"
    assert not check_provenance_model_hash(prov).passed


def test_valid_blender_record_is_not_rescued_by_model_hash(rec):
    rec["model_hash"] = h("a")
    assert not check_provenance_model_hash(rec).passed


def test_other_records_keep_the_existing_check():
    ok = {"model_hash": h("a"), "origin": "diffusion"}
    assert not is_blender_record(ok)
    assert check_provenance_model_hash(ok).passed
    assert check_provenance_model_hash(ok).check == "provenance_model_hash"
    bad = {"model": "m"}
    assert not check_provenance_model_hash(bad).passed
    assert "model_hash" in check_provenance_model_hash(bad).reason


@pytest.mark.parametrize("bad", [[], ["a"], "text", 5, None, 1.5, True])
def test_non_dict_record_fails_without_crashing(bad):
    assert not check_blender_provenance(bad).passed
    assert not check_provenance_model_hash(bad).passed


def test_existing_sidecars_are_not_blender_records():
    assets = Path(__file__).resolve().parents[3] / "assets"
    if not assets.is_dir():
        pytest.skip("assets/ not present")
    files = sorted(assets.rglob("*.provenance.json"))
    assert files
    for f in files:
        assert not is_blender_record(json.loads(f.read_text())), f


# ------------------------------------------------------------------------- sweep


def write(root: Path, rel: str, data) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data))


def test_sweep_passes_blender_record_without_model_hash(tmp_path, rec):
    write(tmp_path, "final/props/a.provenance.json", rec)
    write(tmp_path, "final/props/b.provenance.json", {"model_hash": h("a")})
    results = sweep_provenance_model_hash(tmp_path)
    assert len(results) == 2 and all(r.passed for r in results)


def test_sweep_fails_blender_record_with_model_hash(tmp_path, rec):
    rec["model_hash"] = h("a")
    write(tmp_path, "final/props/a.provenance.json", rec)
    (res,) = sweep_provenance_model_hash(tmp_path)
    assert not res.passed and "model_hash" in res.reason and "final/props/a" in res.reason


def test_sweep_applies_character_rule_by_path(tmp_path, rec):
    write(tmp_path, "character/w.provenance.json", rec)
    (res,) = sweep_provenance_model_hash(tmp_path)
    assert not res.passed and "motion_class" in res.reason


def test_sweep_from_assets_root_applies_character_rule_under_final(tmp_path, rec):
    # CI sweeps ../../assets, so real paths are final/character/...
    write(tmp_path, "final/character/w.provenance.json", rec)
    (res,) = sweep_provenance_model_hash(tmp_path)
    assert not res.passed and "motion_class" in res.reason


def test_check_with_final_prefixed_character_path_needs_fields(rec):
    res = check_blender_provenance(rec, "final/character/w.provenance.json")
    assert not res.passed and "motion_class" in res.reason


def test_final_prefix_non_character_still_exempt(rec):
    assert check_blender_provenance(rec, "final/props/w.provenance.json").passed


def test_baseline_never_exempts_a_wrong_blender_record(tmp_path, rec):
    del rec["generator"]
    write(tmp_path, "final/props/a.provenance.json", rec)
    baseline = frozenset({"final/props/a.provenance.json"})
    (res,) = sweep_provenance_model_hash(tmp_path, baseline=baseline)
    assert not res.passed and "generator" in res.reason
    assert not res.details.get("baseline_exempt")


def test_baseline_still_exempts_non_blender_gaps(tmp_path):
    write(tmp_path, "final/x.provenance.json", {"model_hash": None})
    baseline = frozenset({"final/x.provenance.json"})
    (res,) = sweep_provenance_model_hash(tmp_path, baseline=baseline)
    assert res.passed and res.details["baseline_exempt"]


def test_cli_provenance_model_hash_uses_blender_check(tmp_path, rec, capsys):
    from asset_gate import cli

    p = tmp_path / "a.provenance.json"
    p.write_text(json.dumps(rec))
    assert cli.main(["provenance-model-hash", str(p)]) == 0
    rec["model_hash"] = h("a")
    p.write_text(json.dumps(rec))
    assert cli.main(["provenance-model-hash", str(p)] ) != 0


def test_cli_provenance_sweep_uses_blender_check(tmp_path, rec, capsys):
    from asset_gate import cli

    write(tmp_path, "final/a.provenance.json", rec)
    assert cli.main(["provenance-sweep", str(tmp_path)]) == 0
    del rec["origin"]
    write(tmp_path, "final/a.provenance.json", rec)
    assert cli.main(["provenance-sweep", str(tmp_path)]) != 0

"""Blender record file checks (T-0478, DL-33 "Provenance", DL-34).

Every file a Blender record names must exist in the repo and match its recorded
sha256. Each test builds a tiny throwaway repo under ``tmp_path`` -- no Blender
art, nothing committed as a binary fixture.
"""

# ruff: noqa: E501  -- fixture records and credit lines are clearer on one line each

from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path

import pytest

from asset_gate import blender_files as bf
from asset_gate.blender_files import check_blender_files
from asset_gate.generator import (
    check_generator_hash_matches,
    sweep_generator_hash_matches,
    sweep_provenance_generator_resolvable,
)

SIDECAR_REL = "assets/final/blender/sheet.provenance.json"
PNG_REL = "assets/final/blender/sheet.png"

CREDIT_SA = "- [Moscow Narkomfin 6831](https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_a`)"
CREDIT_BY = "- [Main building 0042](https://commons.wikimedia.org/wiki/File:Main_building_0042.jpg) by Sunny365days, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) (`ref_b`)"
CREDITS_INTRO = "## Training photos\n\nEach was used to train the LoRA.\n\n"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def lfs_pointer(oid: str) -> bytes:
    return f"version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize 12345\n".encode()


SDXL_SHA = "31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b"
IPA = {
    "name": "ip-adapter-plus_sdxl_vit-h.safetensors",
    "source": "h94/IP-Adapter",
    "license": "Apache-2.0",
    "sha256": "3f5062b8400c94b7159665b21ba5c62acdcd7682262743d7f2aefedef00e6581",
}


def picture(pid: str, url: str, author: str, lic: str, ch: str) -> dict:
    return {"id": pid, "source_url": url, "author": author, "license": lic, "sha256": ch * 64}


MANIFEST = {
    "manifest_version": "1",
    "pictures": [
        picture("ref_a", "https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg", "Ludvig14", "CC-BY-SA-4.0", "a"),
        picture("ref_b", "https://commons.wikimedia.org/wiki/File:Main_building_0042.jpg", "Sunny365days", "CC-BY-3.0", "b"),
        picture("ref_c", "https://commons.wikimedia.org/wiki/File:Zero.jpg", "Nobody", "CC0", "c"),
    ],
    "training_settings": {
        "model": {"base_checkpoint": "sd_xl_base_1.0.safetensors"},
        "train": {"resolution": 1024, "learning_rate": 0.0001, "num_epochs": 10},
        "network": {"rank": 16},
    },
}


class Repo:
    def __init__(self, root: Path) -> None:
        self.root = root

    def write(self, rel: str, data: bytes | str) -> str:
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data.encode() if isinstance(data, str) else data)
        return sha(p.read_bytes())

    def read(self, rel: str) -> bytes:
        return (self.root / rel).read_bytes()


def gen_ref(path: str, picture_sha: str, wf_rel: str, wf_sha: str, lora: dict | None, inputs: list) -> dict:
    return {
        "path": path,
        "sha256": picture_sha,
        "comfyui_version": "0.29.0",
        "workflow_path": wf_rel,
        "workflow_sha256": wf_sha,
        "prompt": "a plain grey wall",
        "seed": 7,
        "base_model": {"name": "sd_xl_base_1.0.safetensors", "license": "OpenRAIL++-M", "sha256": SDXL_SHA},
        "lora": lora,
        "other_models": [dict(IPA)],
        "input_images": inputs,
    }


def workflow_json(lora: str, image: str, prompt: str = "a plain grey wall", seed: int = 7) -> str:
    """A small API-format workflow that matches ``gen_ref`` (T-0480 reads inside it)."""
    return json.dumps(
        {
            "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "sd_xl_base_1.0.safetensors"}},
            "2": {"class_type": "LoraLoader", "inputs": {"lora_name": lora, "model": ["1", 0], "clip": ["1", 1]}},
            "3": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["2", 1]}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "blurry", "clip": ["2", 1]}},
            "5": {"class_type": "IPAdapterModelLoader", "inputs": {"ipadapter_file": IPA["name"]}},
            "6": {"class_type": "LoadImage", "inputs": {"image": image}},
            "7": {"class_type": "KSampler", "inputs": {"seed": seed, "model": ["2", 0], "positive": ["3", 0], "negative": ["4", 0]}},
        }
    )


def build(tmp_path: Path, manifest: dict | None = None) -> tuple[Repo, dict]:
    """A tiny repo plus a complete Blender record for it (it passes the record check)."""
    repo = Repo(tmp_path / "repo")
    repo.root.mkdir(parents=True)
    gen = repo.write("assets/src/blender/gen_sheet.py", "print('gen')\n")
    util = repo.write("assets/src/blender/util.py", "X = 1\n")
    wf = repo.write("assets/src/blender/wf.json", workflow_json("x.safetensors", "a.png"))
    wf_nested = repo.write("assets/src/blender/wf_nested.json", workflow_json("y.safetensors", "d.png"))
    man = repo.write("assets/src/lora/manifest.json", json.dumps(manifest or MANIFEST))
    draw = repo.write("assets/src/draw/layout.png", b"layout-drawing-bytes")
    draw_nested = repo.write("assets/src/draw/nested.png", b"nested-drawing-bytes")
    repo.write("tools/draw.py", "print('draw')\n")
    pal = repo.write("assets/final/palette/p.json", '{"colors": []}')
    repo.write("assets/src/blender/LICENSE.rig", "MIT License\n")
    out = repo.write(PNG_REL, b"\x89PNG-sheet-bytes")
    repo.write("CREDITS.md", f"# Credits\n\n{CREDITS_INTRO}{CREDIT_SA}\n{CREDIT_BY}\n")

    nested_drawing = {
        "kind": "drawing",
        "path": "assets/src/draw/nested.png",
        "sha256": draw_nested,
        "script": "tools/draw.py",
        "based_on": [],
    }
    nested_gen = gen_ref(
        "assets/src/ref/nested.png",
        "4" * 64,
        "assets/src/blender/wf_nested.json",
        wf_nested,
        {"path": "assets/final/lora/y.safetensors", "sha256": "5" * 64},
        [{"sha256": draw_nested, "workflow_input": "d.png", "record": nested_drawing}],
    )
    nested_gen["kind"] = "generated"
    top = gen_ref(
        "assets/src/ref/top.png",
        "1" * 64,
        "assets/src/blender/wf.json",
        wf,
        {"path": "assets/final/lora/x.safetensors", "sha256": "2" * 64},
        [{"sha256": "4" * 64, "workflow_input": "a.png", "record": nested_gen}],
    )
    record = {
        "origin": "blender",
        "blender_version": "4.2.3",
        "blender_build_hash": "a1b2c3d4e5f6",
        "blender_archive_sha256": "7" * 64,
        "generator": "assets/src/blender/gen_sheet.py",
        "generator_hash": gen,
        "scripts": [{"path": "assets/src/blender/util.py", "sha256": util}],
        "command": "blender -b -P assets/src/blender/gen_sheet.py -- --view side",
        "python_packages": {"numpy": "2.5.1", "pillow": "12.3.0"},
        "seeds": [0, 42],
        "direct_references": [
            {
                "source_url": "https://example.test/rig",
                "license": "MIT",
                "license_text_path": "assets/src/blender/LICENSE.rig",
                "sha256": "a" * 64,
            }
        ],
        "generated_references": [top],
        "lora_training": [
            {"lora_sha256": "2" * 64, "manifest_path": "assets/src/lora/manifest.json", "manifest_sha256": man},
            {"lora_sha256": "5" * 64, "manifest_path": "assets/src/lora/manifest.json", "manifest_sha256": man},
        ],
        "motion_source": {"kind": "project", "script": "assets/src/blender/gen_sheet.py"},
        "palette_source": {"file": "assets/final/palette/p.json", "taken_from": "1" * 64, "world": "Signal Tower"},
        "palette_sha256": pal,
        "palette_status": {"status": "final", "decided_by": "Dennie"},
        "palette_exception": {"colour": "#7ff0b0", "index": 3, "use": "lamps", "status": "allowed", "allowed_by": "DL-35"},
        "project_drawings": [
            {"path": "assets/src/draw/layout.png", "sha256": draw, "author": "Dennie", "based_on": []}
        ],
        "output_sha256": out,
        "run_id": "T-0478-2026-01-01T00-00-00-000Z",
        "note": "test",
    }
    return repo, record


def run(repo: Repo, record: dict, **kw):
    return check_blender_files(record, repo.root / SIDECAR_REL, repo.root, **kw)


def fails_naming(res, *needles: str) -> None:
    assert not res.passed, res.reason
    for n in needles:
        assert n in res.reason, res.reason


@pytest.fixture
def built(tmp_path):
    return build(tmp_path)


# ------------------------------------------------------------------- happy path


def test_complete_repo_passes(built):
    repo, rec = built
    res = run(repo, rec)
    assert res.passed, res.reason


# --------------------------------------------------- required files: absent / byte change

#: (label, path of the file inside the repo). All carry a recorded sha256.
REQUIRED = [
    "assets/src/blender/gen_sheet.py",
    "assets/src/blender/util.py",
    "assets/src/blender/wf.json",
    "assets/src/blender/wf_nested.json",
    "assets/src/lora/manifest.json",
    "assets/src/draw/layout.png",
    "assets/src/draw/nested.png",
    "assets/final/palette/p.json",
    PNG_REL,
]


@pytest.mark.parametrize("rel", REQUIRED)
def test_required_file_absent_fails_naming_path(built, rel):
    repo, rec = built
    (repo.root / rel).unlink()
    fails_naming(run(repo, rec), rel)


@pytest.mark.parametrize("rel", REQUIRED)
def test_required_file_one_byte_change_fails_naming_path(built, rel):
    repo, rec = built
    data = bytearray(repo.read(rel))
    data[0] ^= 0x01
    (repo.root / rel).write_bytes(bytes(data))
    fails_naming(run(repo, rec), rel, "sha256")


def test_license_text_absent_fails(built):
    repo, rec = built
    (repo.root / "assets/src/blender/LICENSE.rig").unlink()
    fails_naming(run(repo, rec), "assets/src/blender/LICENSE.rig")


def test_license_text_empty_fails(built):
    repo, rec = built
    (repo.root / "assets/src/blender/LICENSE.rig").write_bytes(b"")
    fails_naming(run(repo, rec), "assets/src/blender/LICENSE.rig", "empty")


def test_license_text_unreadable_fails(built):
    repo, rec = built
    p = repo.root / "assets/src/blender/LICENSE.rig"
    p.unlink()
    p.mkdir()  # a directory is not readable text
    fails_naming(run(repo, rec), "assets/src/blender/LICENSE.rig")


def test_license_text_has_no_hash_requirement(built):
    repo, rec = built
    (repo.root / "assets/src/blender/LICENSE.rig").write_text("any other non-empty text")
    assert run(repo, rec).passed


def test_output_hash_is_of_the_png_beside_the_record(built):
    repo, rec = built
    rec["output_sha256"] = "0" * 64
    fails_naming(run(repo, rec), PNG_REL)


def test_generator_and_scripts_must_be_under_assets(built):
    repo, rec = built
    body = repo.write("tools/gen.py", "print(1)\n")
    rec["generator"] = rec["motion_source"]["script"] = "tools/gen.py"
    rec["generator_hash"] = body
    fails_naming(run(repo, rec), "tools/gen.py", "assets/")
    repo2, rec2 = build(repo.root.parent / "second")
    s = repo2.write("tools/util.py", "x\n")
    rec2["scripts"] = [{"path": "tools/util.py", "sha256": s}]
    fails_naming(run(repo2, rec2), "tools/util.py", "assets/")


def test_nested_drawing_inside_generated_input_is_checked(built):
    repo, rec = built
    (repo.root / "assets/src/draw/nested.png").unlink()
    fails_naming(run(repo, rec), "assets/src/draw/nested.png")


# ------------------------------------------------------------------- bad paths


@pytest.mark.parametrize("field", ["generator", "script", "workflow", "manifest", "palette", "license", "drawing"])
@pytest.mark.parametrize("kind", ["absolute", "dotdot", "symlink"])
def test_unsafe_paths_fail(tmp_path, field, kind):
    repo, rec = build(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_text("secret")
    if kind == "absolute":
        bad = str(outside)
    elif kind == "dotdot":
        bad = "assets/../../outside.txt"
    else:
        link = repo.root / "assets/src/blender/link.txt"
        os.symlink(outside, link)
        bad = "assets/src/blender/link.txt"
    h = sha(b"secret")
    if field == "generator":
        rec["generator"], rec["generator_hash"] = bad, h
        rec["motion_source"]["script"] = bad
    elif field == "script":
        rec["scripts"][0] = {"path": bad, "sha256": h}
    elif field == "workflow":
        rec["generated_references"][0].update(workflow_path=bad, workflow_sha256=h)
    elif field == "manifest":
        rec["lora_training"][0].update(manifest_path=bad, manifest_sha256=h)
    elif field == "palette":
        rec["palette_source"]["file"], rec["palette_sha256"] = bad, h
    elif field == "license":
        rec["direct_references"][0]["license_text_path"] = bad
    else:
        rec["project_drawings"][0].update(path=bad, sha256=h)
    res = run(repo, rec)
    fails_naming(res, bad)


def test_windows_absolute_and_backslash_paths_fail(built):
    repo, rec = built
    rec["generator"] = rec["motion_source"]["script"] = "C:\\gen.py"
    fails_naming(run(repo, rec), "C:\\gen.py")


# ---------------------------------------------------------------- generator_hash


@pytest.mark.parametrize("value", ["missing", None, ""])
def test_missing_or_empty_generator_hash_fails(built, value):
    repo, rec = built
    if value == "missing":
        del rec["generator_hash"]
    else:
        rec["generator_hash"] = value
    fails_naming(run(repo, rec), "generator_hash")
    # and on the single-record check: never "not applicable" for a Blender record
    single = check_generator_hash_matches(rec, repo.root)
    assert not single.passed
    assert single.details.get("applicable") is not False


def test_non_blender_record_without_hash_is_still_not_applicable(tmp_path):
    repo = Repo(tmp_path)
    repo.write("assets/src/g.py", "x")
    res = check_generator_hash_matches({"generator": "assets/src/g.py"}, tmp_path)
    assert res.passed and res.details["applicable"] is False


# ------------------------------------------------------------------ LFS pointers


@pytest.mark.parametrize("rel", ["assets/src/lora/manifest.json", PNG_REL, "assets/src/blender/gen_sheet.py", "assets/src/draw/layout.png"])
def test_lfs_pointer_for_a_file_that_must_be_read_fails(built, rel):
    repo, rec = built
    (repo.root / rel).write_bytes(lfs_pointer(sha(b"whatever")))
    fails_naming(run(repo, rec), rel, "content is missing")


# --------------------------------------------------- optional generated pictures


def test_generated_picture_absent_is_reported_not_failed(built):
    repo, rec = built
    res = run(repo, rec)
    assert res.passed
    assert "assets/src/ref/top.png" in res.reason
    assert "assets/src/ref/top.png" in " ".join(res.details["absent"])


def test_generated_picture_present_and_matching_passes(built):
    repo, rec = built
    rec["generated_references"][0]["sha256"] = repo.write("assets/src/ref/top.png", b"picture")
    rec["palette_source"]["taken_from"] = rec["generated_references"][0]["sha256"]
    res = run(repo, rec)
    assert res.passed, res.reason
    assert "assets/src/ref/top.png" not in " ".join(res.details["absent"])


def test_generated_picture_present_and_mismatching_fails(built):
    repo, rec = built
    repo.write("assets/src/ref/top.png", b"picture")
    fails_naming(run(repo, rec), "assets/src/ref/top.png", "sha256")


def test_generated_picture_lfs_pointer_fails_as_missing_content(built):
    repo, rec = built
    repo.write("assets/src/ref/top.png", lfs_pointer(rec["generated_references"][0]["sha256"]))
    fails_naming(run(repo, rec), "assets/src/ref/top.png", "content is missing")


# ------------------------------------------------------------------ LoRA weights

LORA = "assets/final/lora/x.safetensors"


def test_lora_weights_absent_reported_not_failed(built):
    repo, rec = built
    res = run(repo, rec)
    assert res.passed
    assert LORA in " ".join(res.details["absent"])


def test_lora_weights_matching_pass(built):
    repo, rec = built
    rec["generated_references"][0]["lora"]["sha256"] = repo.write(LORA, b"weights")
    rec["lora_training"][0]["lora_sha256"] = sha(b"weights")
    res = run(repo, rec)
    assert res.passed, res.reason
    assert LORA not in " ".join(res.details["absent"])


def test_lora_weights_mismatching_fail(built):
    repo, rec = built
    repo.write(LORA, b"weights")
    fails_naming(run(repo, rec), LORA, "sha256")


def test_lora_weights_lfs_pointer_with_matching_oid_passes(built):
    repo, rec = built
    repo.write(LORA, lfs_pointer(rec["generated_references"][0]["lora"]["sha256"]))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_lora_weights_lfs_pointer_with_other_oid_fails(built):
    repo, rec = built
    repo.write(LORA, lfs_pointer("9" * 64))
    fails_naming(run(repo, rec), LORA)


# ---------------------------------------------------------------- DL-34 hero picture


HERO_SIDECAR = "assets/final/character/blender/player_idle.provenance.json"
HERO_PATH = "assets/src/hero/front_32.png"
HERO_BYTES = b"hero-picture"


def run_at(repo: Repo, rec: dict, sidecar_rel: str):
    return check_blender_files(rec, repo.root / sidecar_rel, repo.root)


def hero_case(tmp_path: Path, monkeypatch) -> tuple[Repo, dict]:
    """A Signal Tower hero sheet: sidecar under assets/final/character/blender/player_*."""
    repo, rec = build(tmp_path)
    hero = sha(HERO_BYTES)
    monkeypatch.setattr(bf, "HERO_PICTURE_SHA256", hero)
    rec["generated_references"][0].update(path=HERO_PATH, sha256=hero)
    rec["palette_source"]["taken_from"] = hero
    rec.update(
        motion_class="walk",
        frame_delta_range=[0.1, 0.5],
        arm_c_benchmark={"score": 1},
        beats_arm_c_benchmark=True,
    )
    rec["output_sha256"] = repo.write("assets/final/character/blender/player_idle.png", b"png")
    return repo, rec


def test_hero_sheet_needs_the_dl34_picture(tmp_path, monkeypatch):
    repo, rec = hero_case(tmp_path, monkeypatch)
    # absent: fails (unlike other generated pictures)
    fails_naming(run_at(repo, rec, HERO_SIDECAR), HERO_PATH)
    # present and matching: passes
    repo.write(HERO_PATH, HERO_BYTES)
    res = run_at(repo, rec, HERO_SIDECAR)
    assert res.passed, res.reason
    # present, wrong bytes: fails
    repo.write(HERO_PATH, b"other")
    fails_naming(run_at(repo, rec, HERO_SIDECAR), HERO_PATH, "sha256")
    # LFS pointer: fails as missing content
    repo.write(HERO_PATH, lfs_pointer(sha(HERO_BYTES)))
    fails_naming(run_at(repo, rec, HERO_SIDECAR), "content is missing")


def test_hero_sheet_palette_must_be_taken_from_the_dl34_picture(tmp_path, monkeypatch):
    repo, rec = hero_case(tmp_path, monkeypatch)
    repo.write(HERO_PATH, HERO_BYTES)
    rec["palette_source"]["taken_from"] = rec["project_drawings"][0]["sha256"]  # a listed drawing
    fails_naming(run_at(repo, rec, HERO_SIDECAR), "DL-34")


def test_hero_sheet_must_list_the_dl34_picture_in_generated_references(tmp_path, monkeypatch):
    repo, rec = hero_case(tmp_path, monkeypatch)
    rec["generated_references"][0]["sha256"] = "1" * 64
    res = run_at(repo, rec, HERO_SIDECAR)
    assert not res.passed


def test_hero_status_comes_from_the_sheet_path_not_the_record(tmp_path, monkeypatch):
    repo, rec = hero_case(tmp_path, monkeypatch)
    # Same record, but the sheet is not a player_* sheet under character/blender: not a hero sheet.
    other = "assets/final/character/blender/enemy_idle.provenance.json"
    repo.write("assets/final/character/blender/enemy_idle.png", b"png")
    res = run_at(repo, rec, other)
    assert res.passed, res.reason
    assert HERO_PATH in " ".join(res.details["absent"])


def test_hero_sheet_in_another_world_is_not_a_hero_sheet(tmp_path, monkeypatch):
    repo, rec = hero_case(tmp_path, monkeypatch)
    rec["palette_source"]["world"] = "Elsewhere"
    res = run_at(repo, rec, HERO_SIDECAR)
    assert res.passed, res.reason


def test_other_sheet_with_the_dl34_picture_treats_it_as_optional(built, monkeypatch):
    repo, rec = built
    hero = sha(HERO_BYTES)
    monkeypatch.setattr(bf, "HERO_PICTURE_SHA256", hero)
    rec["generated_references"][0].update(path=HERO_PATH, sha256=hero)
    rec["palette_source"]["taken_from"] = hero
    res = run(repo, rec)
    assert res.passed, res.reason
    assert HERO_PATH in " ".join(res.details["absent"])
    repo.write(HERO_PATH, b"other")
    fails_naming(run(repo, rec), HERO_PATH, "sha256")


def test_dl34_constant_is_the_published_hash():
    assert bf.HERO_PICTURE_SHA256 == "2e7ef71d82284469c28b1dd3bb2d91aa9285f216d3e08239e585fed7f18b8a60"


# ------------------------------------------------------------ manifest check reused


def test_manifest_failing_the_blender_manifest_check_fails(tmp_path):
    bad = copy.deepcopy(MANIFEST)
    bad["pictures"][2]["license"] = "CC-BY-NC-4.0"
    repo, rec = build(tmp_path, bad)
    fails_naming(run(repo, rec), "assets/src/lora/manifest.json", "CC-BY-NC-4.0")


# ----------------------------------------------------------------------- credits


def set_credits(repo: Repo, text: str) -> None:
    repo.write("CREDITS.md", text)


def credits_doc(*lines: str, intro: str = CREDITS_INTRO) -> str:
    return "# Credits\n\n" + intro + "\n".join(lines) + "\n"


def test_credits_file_missing_fails(built):
    repo, rec = built
    (repo.root / "CREDITS.md").unlink()
    fails_naming(run(repo, rec), "CREDITS.md")


def test_cc0_pictures_need_no_credit(built):
    repo, rec = built
    assert "Zero" not in repo.read("CREDITS.md").decode()
    assert run(repo, rec).passed


@pytest.mark.parametrize("which", ["sa", "by"])
def test_missing_credit_fails_naming_picture(built, which):
    repo, rec = built
    kept = CREDIT_BY if which == "sa" else CREDIT_SA
    set_credits(repo, credits_doc(kept))
    fails_naming(run(repo, rec), "ref_a" if which == "sa" else "ref_b", "credit")


@pytest.mark.parametrize(
    ("old", "new", "what"),
    [
        ("by Ludvig14", "by Somebody Else", "author"),
        ("[Moscow Narkomfin 6831]", "[Wrong Title]", "title"),
        ("CC BY-SA 4.0", "CC BY-SA 3.0", "licence"),
        ("https://creativecommons.org/licenses/by-sa/4.0/", "https://creativecommons.org/licenses/by-sa/3.0/", "licence link"),
        ("[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)", "CC BY-SA 4.0", "licence link"),
        ("CC BY-SA 4.0", "CC BY 4.0", "licence"),
    ],
)
def test_incorrect_credit_fails(built, old, new, what):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA.replace(old, new, 1), CREDIT_BY))
    res = run(repo, rec)
    fails_naming(res, "ref_a")


def test_credit_for_other_source_url_does_not_count(built):
    repo, rec = built
    wrong = CREDIT_SA.replace("File:Moscow_Narkomfin_6831.jpg", "File:Other.jpg")
    set_credits(repo, credits_doc(wrong, CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a")


def test_percent_encoded_source_url_in_credit_matches(built):
    repo, rec = built
    enc = CREDIT_BY.replace("Main_building_0042", "Main%5Fbuilding_0042")
    set_credits(repo, credits_doc(CREDIT_SA, enc))
    assert run(repo, rec).passed


def test_training_statement_missing_everywhere_fails(built):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA, CREDIT_BY, intro="## Photos\n\nHere are some photos.\n\n"))
    fails_naming(run(repo, rec), "LoRA", "training")


def test_training_statement_on_the_entry_itself_is_enough(built):
    repo, rec = built
    sa = CREDIT_SA + " Used to train the LoRA."
    by = CREDIT_BY + " Used to train the LoRA."
    set_credits(repo, credits_doc(sa, by, intro="## Photos\n\nHere are some photos.\n\n"))
    assert run(repo, rec).passed


def test_training_statement_in_another_section_does_not_count(built):
    repo, rec = built
    doc = "# Credits\n\n## Other\n\nEverything was used to train the LoRA.\n\n## Photos\n\nSome photos.\n\n" + CREDIT_SA + "\n" + CREDIT_BY + "\n"
    set_credits(repo, doc)
    fails_naming(run(repo, rec), "training")


def test_uploader_is_accepted_as_author(tmp_path):
    m = copy.deepcopy(MANIFEST)
    m["pictures"][0] = {
        "id": "ref_a",
        "source_url": "https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg",
        "uploader": "UploaderName",
        "license": "CC-BY-SA-4.0",
        "sha256": "a" * 64,
    }
    repo, rec = build(tmp_path, m)
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by UploaderName (uploader; no author named)"), CREDIT_BY))
    assert run(repo, rec).passed
    set_credits(repo, credits_doc(CREDIT_SA, CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a")


# ------------------------------------------------------------------------ sweeps


def write_sidecar(repo: Repo, rec: dict) -> None:
    repo.write(SIDECAR_REL, json.dumps(rec))


def both(repo: Repo, baseline=frozenset()):
    root = repo.root / "assets"
    a = sweep_provenance_generator_resolvable(root, repo.root, baseline=baseline)
    b = sweep_generator_hash_matches(root, repo.root)
    return a, b


def test_both_sweeps_pass_a_complete_blender_record(built):
    repo, rec = built
    write_sidecar(repo, rec)
    a, b = both(repo)
    assert [r.passed for r in a] == [True] and [r.passed for r in b] == [True]


@pytest.mark.parametrize("rel", ["assets/src/blender/util.py", "assets/src/lora/manifest.json", PNG_REL])
def test_both_sweeps_fail_on_a_changed_file(built, rel):
    repo, rec = built
    write_sidecar(repo, rec)
    (repo.root / rel).write_bytes(repo.read(rel) + b"x")
    a, b = both(repo)
    assert not a[0].passed and rel in a[0].reason
    assert not b[0].passed and rel in b[0].reason


def test_baseline_entry_does_not_excuse_a_blender_record(built):
    repo, rec = built
    write_sidecar(repo, rec)
    (repo.root / "assets/src/blender/util.py").unlink()
    a, _ = both(repo, baseline=frozenset({"final/blender/sheet.provenance.json"}))
    assert not a[0].passed
    assert not a[0].details.get("baseline_exempt")


def test_sweeps_leave_non_blender_records_alone(tmp_path):
    repo = Repo(tmp_path)
    body = repo.write("assets/src/g.py", "x")
    repo.write("assets/final/a.provenance.json", json.dumps({"generator": "assets/src/g.py", "generator_hash": body}))
    repo.write("assets/final/b.provenance.json", json.dumps({"generator": "assets/src/g.py"}))
    repo.write("assets/final/c.provenance.json", json.dumps({"generator": "nowhere.py", "generator_hash": "0" * 64}))
    a, b = both(repo)
    assert [r.passed for r in a] == [True, True, False]
    assert [r.passed for r in b] == [True, True, True]  # c: unresolved generator is n/a here
    assert b[1].details["applicable"] is False


# ------------------------------------------------- the record check runs first (T-0476)


def test_main_record_passes_the_record_check(built):
    from asset_gate.blender_provenance import check_blender_provenance

    _, rec = built
    res = check_blender_provenance(rec, "final/blender/sheet.provenance.json")
    assert res.passed, res.reason


def test_record_failing_the_record_check_reports_its_reasons_and_opens_no_file(built, monkeypatch):
    repo, rec = built
    del rec["seeds"]
    opened: list = []
    real_read = Path.read_bytes

    def spy(self):
        opened.append(self)
        return real_read(self)

    monkeypatch.setattr(Path, "read_bytes", spy)
    res = run(repo, rec)
    fails_naming(res, "seeds")
    assert opened == []


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("scripts", True),
        ("generated_references", True),
        ("direct_references", "x"),
        ("lora_training", 5),
        ("project_drawings", {"a": 1}),
        ("palette_source", []),
    ],
)
def test_wrong_typed_fields_fail_instead_of_raising(built, key, value):
    repo, rec = built
    rec[key] = value
    assert not run(repo, rec).passed


def test_picture_with_a_list_path_fails_instead_of_raising(built):
    repo, rec = built
    rec["generated_references"][0]["path"] = []
    assert not run(repo, rec).passed


def test_a_record_that_is_not_an_object_fails(built):
    repo, _ = built
    assert not run(repo, []).passed


# ------------------------------------------------ sweeps survive bad sidecars (T-0478)


def test_sweeps_report_invalid_json_and_go_on(built):
    repo, rec = built
    repo.write("assets/final/blender/a_bad.provenance.json", "{not json")
    write_sidecar(repo, rec)
    for results in both(repo):
        assert [r.passed for r in results] == [False, True]
        assert "a_bad.provenance.json" in results[0].reason


@pytest.mark.parametrize("body", ["[]", '"text"', "null", "3"])
def test_sweeps_report_a_sidecar_that_is_not_an_object_and_go_on(built, body):
    repo, rec = built
    repo.write("assets/final/blender/a_bad.provenance.json", body)
    write_sidecar(repo, rec)
    for results in both(repo):
        assert [r.passed for r in results] == [False, True]
        assert "a_bad.provenance.json" in results[0].reason


def test_sweeps_report_an_unreadable_sidecar_and_go_on(built):
    repo, rec = built
    repo.write("assets/final/blender/a_bad.provenance.json", b"\xff\xfe\x00bad")
    write_sidecar(repo, rec)
    for results in both(repo):
        assert [r.passed for r in results] == [False, True]


@pytest.mark.parametrize(
    ("key", "value"), [("scripts", True), ("generated_references", True), ("origin", None)]
)
def test_sweeps_go_on_after_a_blender_record_with_wrong_types(built, key, value):
    repo, rec = built
    bad = copy.deepcopy(rec)
    bad[key] = value
    repo.write("assets/final/blender/a_bad.provenance.json", json.dumps(bad))
    write_sidecar(repo, rec)
    for results in both(repo):
        assert [r.passed for r in results] == [False, True]


def test_sweeps_go_on_after_a_picture_with_a_list_path(built):
    repo, rec = built
    bad = copy.deepcopy(rec)
    bad["generated_references"][0]["path"] = []
    repo.write("assets/final/blender/a_bad.provenance.json", json.dumps(bad))
    write_sidecar(repo, rec)
    for results in both(repo):
        assert [r.passed for r in results] == [False, True]


# ----------------------------------------- every record of a picture is checked (T-0478)

LORA2 = "assets/final/lora/z.safetensors"


def with_second_reference(rec: dict) -> dict:
    second = copy.deepcopy(rec["generated_references"][0])
    second["input_images"] = []
    rec["generated_references"].append(second)
    return second


def test_second_reference_to_the_same_picture_with_another_workflow_hash_fails(built):
    repo, rec = built
    second = with_second_reference(rec)
    second["workflow_sha256"] = "0" * 64
    fails_naming(run(repo, rec), "assets/src/blender/wf.json", "sha256")


def test_second_reference_to_the_same_picture_with_another_workflow_file_fails(built):
    repo, rec = built
    second = with_second_reference(rec)
    second["workflow_path"] = "assets/src/blender/missing_wf.json"
    fails_naming(run(repo, rec), "assets/src/blender/missing_wf.json")


def test_second_reference_to_the_same_picture_with_another_lora_is_checked(built):
    repo, rec = built
    second = with_second_reference(rec)
    second["lora"] = {"path": LORA2, "sha256": "6" * 64}
    rec["lora_training"].append(
        {"lora_sha256": "6" * 64, "manifest_path": "assets/src/lora/manifest.json", "manifest_sha256": rec["lora_training"][0]["manifest_sha256"]}
    )
    repo.write(LORA2, b"not the recorded weights")
    fails_naming(run(repo, rec), LORA2, "sha256")


# ---------------------------------------------------- drawing scripts (T-0478)


def test_drawing_script_that_is_missing_fails(built):
    repo, rec = built
    (repo.root / "tools/draw.py").unlink()
    fails_naming(run(repo, rec), "tools/draw.py")


def test_top_level_drawing_script_must_exist(built):
    repo, rec = built
    rec["project_drawings"][0]["script"] = "tools/missing_layout.py"
    fails_naming(run(repo, rec), "tools/missing_layout.py")


def test_drawing_script_outside_assets_is_fine(built):
    repo, rec = built
    rec["project_drawings"][0]["script"] = "tools/draw.py"
    res = run(repo, rec)
    assert res.passed, res.reason


@pytest.mark.parametrize("kind", ["absolute", "dotdot", "symlink"])
def test_drawing_script_must_stay_inside_the_repo(tmp_path, kind):
    repo, rec = build(tmp_path)
    outside = tmp_path / "outside.py"
    outside.write_text("x")
    if kind == "absolute":
        bad = str(outside)
    elif kind == "dotdot":
        bad = "tools/../../outside.py"
    else:
        os.symlink(outside, repo.root / "tools/link.py")
        bad = "tools/link.py"
    rec["project_drawings"][0]["script"] = bad
    fails_naming(run(repo, rec), bad)


# ---------------------------------------------------- Git LFS pointer shape (T-0478)


def pointer(*lines: str, eol: str = "\n") -> bytes:
    return (eol.join(lines) + eol).encode()


VERSION = "version https://git-lfs.github.com/spec/v1"


@pytest.mark.parametrize("eol", ["\n", "\r\n"])
def test_a_well_formed_pointer_in_either_line_ending_is_accepted_for_weights(built, eol):
    repo, rec = built
    oid = rec["generated_references"][0]["lora"]["sha256"]
    repo.write(LORA, pointer(VERSION, f"oid sha256:{oid}", "size 12", eol=eol))
    res = run(repo, rec)
    assert res.passed, res.reason


@pytest.mark.parametrize("eol", ["\n", "\r\n"])
def test_a_well_formed_pointer_in_place_of_a_required_file_fails(built, eol):
    repo, rec = built
    rel = "assets/src/lora/manifest.json"
    repo.write(rel, pointer(VERSION, f"oid sha256:{'a' * 64}", "size 12", eol=eol))
    fails_naming(run(repo, rec), rel, "content is missing")


def malformed_pointers(oid: str) -> dict[str, bytes]:
    return {
        "no size": pointer(VERSION, f"oid sha256:{oid}"),
        "size not a number": pointer(VERSION, f"oid sha256:{oid}", "size twelve"),
        "size negative": pointer(VERSION, f"oid sha256:{oid}", "size -1"),
        "size empty": pointer(VERSION, f"oid sha256:{oid}", "size "),
        "two oids": pointer(VERSION, f"oid sha256:{oid}", f"oid sha256:{'9' * 64}", "size 12"),
        "two oids, other first": pointer(VERSION, f"oid sha256:{'9' * 64}", f"oid sha256:{oid}", "size 12"),
        "two sizes": pointer(VERSION, f"oid sha256:{oid}", "size 12", "size 13"),
        "extra line": pointer(VERSION, f"oid sha256:{oid}", "size 12", "extra x"),
        "no oid": pointer(VERSION, "size 12"),
        "short oid": pointer(VERSION, f"oid sha256:{oid[:-1]}", "size 12"),
    }


@pytest.mark.parametrize("name", list(malformed_pointers("a" * 64)))
def test_a_malformed_pointer_never_counts_as_matching_weights(built, name):
    repo, rec = built
    oid = rec["generated_references"][0]["lora"]["sha256"]
    repo.write(LORA, malformed_pointers(oid)[name])
    fails_naming(run(repo, rec), LORA)


@pytest.mark.parametrize("name", list(malformed_pointers("a" * 64)))
def test_a_malformed_pointer_in_place_of_a_required_file_fails(built, name):
    repo, rec = built
    rel = "assets/src/blender/gen_sheet.py"
    repo.write(rel, malformed_pointers("a" * 64)[name])
    res = run(repo, rec)
    assert not res.passed and rel in res.reason


# --------------------------------------------------------- file errors (T-0478)


def test_licence_text_that_is_not_utf8_fails(built):
    repo, rec = built
    repo.write("assets/src/blender/LICENSE.rig", b"\xff\xfe\x80 not text")
    fails_naming(run(repo, rec), "assets/src/blender/LICENSE.rig")


def test_unreadable_credits_file_fails_instead_of_raising(built):
    repo, rec = built
    repo.write("CREDITS.md", b"\xff\xfe\x80 not text")
    fails_naming(run(repo, rec), "CREDITS.md")


def test_credits_that_is_a_directory_fails_instead_of_raising(built):
    repo, rec = built
    (repo.root / "CREDITS.md").unlink()
    (repo.root / "CREDITS.md").mkdir()
    fails_naming(run(repo, rec), "CREDITS.md")


@pytest.mark.parametrize("field", ["generator", "workflow", "licence"])
def test_symlink_loop_fails_instead_of_raising(built, field):
    repo, rec = built
    loop = repo.root / "assets/src/blender/loop"
    os.symlink("loop", loop)
    bad = "assets/src/blender/loop"
    if field == "generator":
        rec["generator"], rec["generator_hash"] = bad, "a" * 64
        rec["motion_source"]["script"] = bad
    elif field == "workflow":
        rec["generated_references"][0]["workflow_path"] = bad
    else:
        rec["direct_references"][0]["license_text_path"] = bad
    res = run(repo, rec)
    assert not res.passed and bad in res.reason


# ------------------------------------------------ credits, line by line (T-0478)

TITLE_FIX = "Moscow Narkomfin 6831"


def committed_pair_errors() -> list[str]:
    repo_root = Path(__file__).resolve().parents[3]
    from asset_gate.lora_manifest import _load

    rel = "assets/src/lora/blender_training_manifest.json"
    mod = _load()
    manifest = mod.load_blender_manifest(repo_root / rel, root=repo_root)
    c = bf._Ctx(repo_root)
    bf._check_credits(c, rel, manifest)
    return c.errors


def test_the_committed_manifest_and_the_committed_credits_pass_together():
    assert committed_pair_errors() == []


def test_the_committed_credits_cover_every_cc_by_picture():
    repo_root = Path(__file__).resolve().parents[3]
    from asset_gate.lora_manifest import _load

    manifest = _load().load_blender_manifest(
        repo_root / "assets/src/lora/blender_training_manifest.json", root=repo_root
    )
    assert sum(1 for p in manifest.pictures if p.license.startswith("CC-BY")) == 36


def test_wrong_title_with_a_right_address_fails(built):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA.replace("[Moscow Narkomfin 6831]", "[Moscow Narkomfin 6832]"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "title")


def test_a_title_that_only_contains_the_right_one_fails(built):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA.replace("[Moscow Narkomfin 6831]", "[The Moscow Narkomfin 6831 house]"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "title")


def author_manifest(author: str) -> dict:
    m = copy.deepcopy(MANIFEST)
    m["pictures"][0]["author"] = author
    return m


def test_a_longer_author_than_the_manifest_one_fails(tmp_path):
    repo, rec = build(tmp_path, author_manifest("Ann"))
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by Anna"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "author")


def test_a_shorter_author_than_the_manifest_one_fails(tmp_path):
    repo, rec = build(tmp_path, author_manifest("Anna"))
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by Ann"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "author")


def test_the_exact_author_passes(tmp_path):
    repo, rec = build(tmp_path, author_manifest("Ann"))
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by Ann"), CREDIT_BY))
    assert run(repo, rec).passed


def test_a_trailing_commons_suffix_on_the_manifest_author_is_dropped(tmp_path):
    repo, rec = build(tmp_path, author_manifest("Ludvig14 / Wikimedia Commons"))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_a_longer_file_name_in_the_address_fails(tmp_path):
    m = copy.deepcopy(MANIFEST)
    m["pictures"][0]["source_url"] = "https://commons.wikimedia.org/wiki/File:House.jpg"
    repo2, rec2 = build(tmp_path, m)
    credit = "- [House](https://commons.wikimedia.org/wiki/File:House.jpg.old) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_a`)"
    set_credits(repo2, credits_doc(credit, CREDIT_BY))
    fails_naming(run(repo2, rec2), "ref_a")
    good = credit.replace("File:House.jpg.old", "File:House.jpg")
    set_credits(repo2, credits_doc(good, CREDIT_BY))
    assert run(repo2, rec2).passed


def test_the_licence_link_must_be_exact(built):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA.replace("licenses/by-sa/4.0/", "licenses/by-sa/4.0/legalcode"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "licence")


def test_several_lines_with_one_address_one_fully_correct_is_enough(built):
    repo, rec = built
    wrong = CREDIT_SA.replace("by Ludvig14", "by Somebody Else")
    set_credits(repo, credits_doc(wrong, CREDIT_SA, CREDIT_BY))
    res = run(repo, rec)
    assert res.passed, res.reason
    set_credits(repo, credits_doc(wrong, wrong.replace("[Moscow Narkomfin 6831]", "[X]"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a")


def test_an_address_shown_only_in_free_text_is_not_a_credit(built):
    repo, rec = built
    stray = "- See https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg by Ludvig14, CC BY-SA 4.0"
    set_credits(repo, credits_doc(stray, CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "credit")


@pytest.mark.parametrize(
    "statement",
    ["Not used to train the LoRA.", "This photo was not used to train the LoRA.", "Never used to train the LoRA.", "Was never used to train the LoRA."],
)
def test_a_negated_training_statement_fails(built, statement):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA + " " + statement, CREDIT_BY + " Used to train the LoRA.", intro="## Photos\n\nSome photos.\n\n"))
    fails_naming(run(repo, rec), "ref_a", "training")


def test_a_negated_statement_in_the_section_intro_fails(built):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA, CREDIT_BY, intro="## Photos\n\nThe photos below were not used to train the LoRA.\n\n"))
    fails_naming(run(repo, rec), "training")


@pytest.mark.parametrize(
    "statement",
    [
        "Each was used to train the LoRA.",
        "All were used to train the LoRA.",
        "It was used to train the LoRA.",
        "Used to train the LoRA.",
        "EACH WAS USED TO TRAIN THE LORA.",
    ],
)
def test_the_four_accepted_training_sentences_pass(built, statement):
    repo, rec = built
    on_lines = credits_doc(CREDIT_SA + " " + statement, CREDIT_BY + " " + statement, intro="## Photos\n\nSome photos.\n\n")
    set_credits(repo, on_lines)
    res = run(repo, rec)
    assert res.passed, res.reason
    set_credits(repo, credits_doc(CREDIT_SA, CREDIT_BY, intro="## Photos\n\nCC BY. " + statement + "\n\n"))
    res = run(repo, rec)
    assert res.passed, res.reason


@pytest.mark.parametrize(
    "statement",
    [
        "None of these photos were used to train the LoRA.",
        "Not all of these pictures were used to train the LoRA.",
        "These were never intended to be used to train the LoRA.",
        "This photo was used to train the LoRA.",
    ],
)
def test_other_sentences_about_training_are_refused(built, statement):
    repo, rec = built
    set_credits(repo, credits_doc(CREDIT_SA + " " + statement, CREDIT_BY + " " + statement, intro="## Photos\n\nSome photos.\n\n"))
    fails_naming(run(repo, rec), "training")
    set_credits(repo, credits_doc(CREDIT_SA, CREDIT_BY, intro="## Photos\n\n" + statement + "\n\n"))
    fails_naming(run(repo, rec), "training")


def test_a_line_break_in_the_statement_counts_as_a_space(built):
    repo, rec = built
    intro = "## Photos\n\nEach was used to train\nthe LoRA.\n\n"
    set_credits(repo, credits_doc(CREDIT_SA, CREDIT_BY, intro=intro))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_a_credit_that_wraps_over_two_lines_is_one_credit(built):
    repo, rec = built
    wrapped = CREDIT_SA.replace(" by Ludvig14, ", "\n  by Ludvig14,\n  ")
    set_credits(repo, credits_doc(wrapped, CREDIT_BY))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_text_after_the_first_credit_is_not_the_start_of_the_section(built):
    repo, rec = built
    doc = "# Credits\n\n## Photos\n\n" + CREDIT_SA + "\n" + CREDIT_BY + "\n\nAll of this was used to train the LoRA.\n"
    set_credits(repo, doc)
    fails_naming(run(repo, rec), "training")


# ------------------------------------- the manifest's `credits` mapping (T-0478)


def with_credits(mapping) -> dict:
    m = copy.deepcopy(MANIFEST)
    m["credits"] = mapping
    return m


def test_credits_mapping_title_is_compared_exactly(tmp_path):
    repo, rec = build(tmp_path, with_credits({"ref_a": {"title": "Narkomfin, Moscow"}}))
    fails_naming(run(repo, rec), "ref_a", "title")
    set_credits(repo, credits_doc(CREDIT_SA.replace("[Moscow Narkomfin 6831]", "[Narkomfin, Moscow]"), CREDIT_BY))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_credits_mapping_author_is_compared_exactly(tmp_path):
    repo, rec = build(tmp_path, with_credits({"ref_a": {"author": "Ludvig14 (cropped by someone)"}}))
    fails_naming(run(repo, rec), "ref_a", "author")
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by Ludvig14 (cropped by someone)"), CREDIT_BY))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_credits_mapping_with_both_keys(tmp_path):
    m = with_credits({"ref_a": {"title": "T", "author": "A B"}})
    repo, rec = build(tmp_path, m)
    set_credits(repo, credits_doc(CREDIT_SA.replace("[Moscow Narkomfin 6831]", "[T]").replace("by Ludvig14", "by A B"), CREDIT_BY))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_uploader_name_and_note_are_compared_separately(tmp_path):
    m = copy.deepcopy(MANIFEST)
    m["pictures"][0] = {
        "id": "ref_a",
        "source_url": "https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg",
        "uploader": "UploaderName",
        "license": "CC-BY-SA-4.0",
        "sha256": "a" * 64,
    }
    repo, rec = build(tmp_path, m)
    for ok in ("by UploaderName (uploader; no author named)", "by UploaderName (uploader; no author named on Commons)"):
        set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", ok), CREDIT_BY))
        res = run(repo, rec)
        assert res.passed, res.reason
    for bad in ("by UploaderName", "by UploaderNameX (uploader; no author named)", "by Other (uploader; no author named)", "by UploaderName (uploader)"):
        set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", bad), CREDIT_BY))
        fails_naming(run(repo, rec), "ref_a", "author")


def test_uploader_with_a_full_author_text_in_the_mapping_is_compared_exactly(tmp_path):
    m = copy.deepcopy(MANIFEST)
    m["pictures"][0] = {
        "id": "ref_a",
        "source_url": "https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg",
        "uploader": "UploaderName",
        "license": "CC-BY-SA-4.0",
        "sha256": "a" * 64,
    }
    m["credits"] = {"ref_a": {"author": "UploaderName (uploader; no author named on Commons)"}}
    repo, rec = build(tmp_path, m)
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by UploaderName (uploader; no author named on Commons)"), CREDIT_BY))
    res = run(repo, rec)
    assert res.passed, res.reason
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by UploaderName (uploader; no author named)"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "author")


@pytest.mark.parametrize(
    "mapping",
    [
        {"ref_nope": {"title": "x"}},
        {"ref_a": {}},
        {"ref_a": {"title": ""}},
        {"ref_a": {"author": "   "}},
        {"ref_a": {"title": 3}},
        {"ref_a": {"colour": "x"}},
        {"ref_a": {"title": "x", "colour": "y"}},
        {"ref_a": "x"},
        ["ref_a"],
    ],
)
def test_invalid_credits_mapping_fails_the_manifest_check(tmp_path, mapping):
    repo, rec = build(tmp_path, with_credits(mapping))
    fails_naming(run(repo, rec), "assets/src/lora/manifest.json", "credits")


# ------------------------------------------------------------- fix round 2 (T-0478)


def test_hero_sheet_is_recognised_when_the_sweeps_run_the_way_ci_runs_them(tmp_path, monkeypatch):
    repo, rec = hero_case(tmp_path, monkeypatch)
    rec["palette_source"]["taken_from"] = rec["project_drawings"][0]["sha256"]  # not the DL-34 picture
    repo.write(HERO_SIDECAR, json.dumps(rec))
    cwd = repo.root / "tools" / "asset-gate"
    cwd.mkdir(parents=True)
    monkeypatch.chdir(cwd)
    a = sweep_provenance_generator_resolvable(Path("../../assets"), Path("../../"), baseline=frozenset())
    b = sweep_generator_hash_matches(Path("../../assets"), Path("../../"))
    assert [r.passed for r in a] == [False] and [r.passed for r in b] == [False]
    assert "DL-34" in a[0].reason and "DL-34" in b[0].reason


def test_direct_call_with_dotdot_sidecar_path_still_sees_a_hero_sheet(tmp_path, monkeypatch):
    repo, rec = hero_case(tmp_path, monkeypatch)
    rec["palette_source"]["taken_from"] = rec["project_drawings"][0]["sha256"]
    cwd = repo.root / "tools" / "asset-gate"
    cwd.mkdir(parents=True)
    monkeypatch.chdir(cwd)
    res = check_blender_files(rec, Path("../../" + HERO_SIDECAR), Path("../../"))
    fails_naming(res, "DL-34")


def test_licence_text_that_is_an_lfs_pointer_fails(built):
    repo, rec = built
    repo.write("assets/src/blender/LICENSE.rig", lfs_pointer("a" * 64))
    fails_naming(run(repo, rec), "assets/src/blender/LICENSE.rig", "content is missing")


@pytest.mark.parametrize("address", ["Mariupol_2007_(33).jpg", "Mariupol_2007_%2833%29.jpg"])
@pytest.mark.parametrize("in_credit", ["Mariupol_2007_(33).jpg", "Mariupol_2007_%2833%29.jpg"])
def test_source_address_with_round_brackets_matches(tmp_path, address, in_credit):
    m = copy.deepcopy(MANIFEST)
    m["pictures"][0]["source_url"] = "https://commons.wikimedia.org/wiki/File:" + address
    repo, rec = build(tmp_path, m)
    line = (
        "- [Mariupol 2007 (33)](https://commons.wikimedia.org/wiki/File:" + in_credit + ") by Ludvig14, "
        "[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_a`)"
    )
    set_credits(repo, credits_doc(line, CREDIT_BY))
    res = run(repo, rec)
    assert res.passed, res.reason


def test_mapped_author_for_an_uploader_picture_must_carry_the_note(tmp_path):
    m = copy.deepcopy(MANIFEST)
    m["pictures"][0] = {
        "id": "ref_a",
        "source_url": "https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg",
        "uploader": "UploaderName",
        "license": "CC-BY-SA-4.0",
        "sha256": "a" * 64,
    }
    m["credits"] = {"ref_a": {"author": "UploaderName"}}
    repo, rec = build(tmp_path, m)
    set_credits(repo, credits_doc(CREDIT_SA.replace("by Ludvig14", "by UploaderName"), CREDIT_BY))
    fails_naming(run(repo, rec), "ref_a", "author")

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
CREDITS_INTRO = "## Training photos\n\nEach photo below was used to train the LoRA.\n\n"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def lfs_pointer(oid: str) -> bytes:
    return f"version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize 12345\n".encode()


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


def build(tmp_path: Path, manifest: dict | None = None) -> tuple[Repo, dict]:
    repo = Repo(tmp_path / "repo")
    repo.root.mkdir(parents=True)
    gen = repo.write("assets/src/blender/gen_sheet.py", "print('gen')\n")
    util = repo.write("assets/src/blender/util.py", "X = 1\n")
    wf = repo.write("assets/src/blender/wf.json", '{"wf": 1}')
    wf_nested = repo.write("assets/src/blender/wf_nested.json", '{"wf": 2}')
    man = repo.write("assets/src/lora/manifest.json", json.dumps(manifest or MANIFEST))
    draw = repo.write("assets/src/draw/layout.png", b"layout-drawing-bytes")
    draw_nested = repo.write("assets/src/draw/nested.png", b"nested-drawing-bytes")
    pal = repo.write("assets/final/palette/p.json", '{"colors": []}')
    lic = repo.write("assets/src/blender/LICENSE.rig", "MIT License\n")
    out = repo.write(PNG_REL, b"\x89PNG-sheet-bytes")
    repo.write("CREDITS.md", f"# Credits\n\n{CREDITS_INTRO}{CREDIT_SA}\n{CREDIT_BY}\n")

    nested_gen = {
        "kind": "generated",
        "path": "assets/src/ref/nested.png",
        "sha256": "4" * 64,
        "workflow_path": "assets/src/blender/wf_nested.json",
        "workflow_sha256": wf_nested,
        "lora": None,
        "input_images": [
            {
                "sha256": sha(b"nested-drawing-bytes"),
                "workflow_input": "d.png",
                "record": {
                    "kind": "drawing",
                    "path": "assets/src/draw/nested.png",
                    "sha256": draw_nested,
                    "script": "tools/draw.py",
                    "based_on": [],
                },
            }
        ],
    }
    record = {
        "origin": "blender",
        "generator": "assets/src/blender/gen_sheet.py",
        "generator_hash": gen,
        "scripts": [{"path": "assets/src/blender/util.py", "sha256": util}],
        "direct_references": [
            {
                "source_url": "https://example.test/rig",
                "license": "MIT",
                "license_text_path": "assets/src/blender/LICENSE.rig",
                "sha256": "a" * 64,
            }
        ],
        "generated_references": [
            {
                "path": "assets/src/ref/top.png",
                "sha256": "1" * 64,
                "workflow_path": "assets/src/blender/wf.json",
                "workflow_sha256": wf,
                "lora": {"path": "assets/final/lora/x.safetensors", "sha256": "2" * 64},
                "input_images": [
                    {"sha256": "4" * 64, "workflow_input": "a.png", "record": nested_gen}
                ],
            }
        ],
        "lora_training": [
            {"lora_sha256": "2" * 64, "manifest_path": "assets/src/lora/manifest.json", "manifest_sha256": man}
        ],
        "palette_source": {"file": "assets/final/palette/p.json", "taken_from": "1" * 64, "world": "Signal Tower"},
        "palette_sha256": pal,
        "project_drawings": [
            {"path": "assets/src/draw/layout.png", "sha256": draw, "author": "Dennie", "based_on": []}
        ],
        "output_sha256": out,
        "note": "test",
    }
    assert lic and out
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
    rec["generator"] = "tools/gen.py"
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
    rec["generator"] = "C:\\gen.py"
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


def test_hero_sheet_needs_the_dl34_picture(built, monkeypatch):
    repo, rec = built
    picture_bytes = b"hero-picture"
    monkeypatch.setattr(bf, "HERO_PICTURE_SHA256", sha(picture_bytes))
    rec["generated_references"][0]["sha256"] = sha(picture_bytes)
    rec["generated_references"][0]["path"] = "assets/src/hero/front_32.png"
    rec["palette_source"]["taken_from"] = sha(picture_bytes)
    # absent: fails (unlike other generated pictures)
    fails_naming(run(repo, rec), "assets/src/hero/front_32.png")
    # present and matching: passes
    repo.write("assets/src/hero/front_32.png", picture_bytes)
    assert run(repo, rec).passed
    # present, wrong bytes: fails
    repo.write("assets/src/hero/front_32.png", b"other")
    fails_naming(run(repo, rec), "assets/src/hero/front_32.png", "sha256")
    # LFS pointer: fails as missing content
    repo.write("assets/src/hero/front_32.png", lfs_pointer(sha(picture_bytes)))
    fails_naming(run(repo, rec), "content is missing")


def test_hero_sheet_without_a_listed_picture_fails(built, monkeypatch):
    repo, rec = built
    monkeypatch.setattr(bf, "HERO_PICTURE_SHA256", "7" * 64)
    rec["palette_source"]["taken_from"] = "7" * 64
    fails_naming(run(repo, rec), "7" * 64)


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

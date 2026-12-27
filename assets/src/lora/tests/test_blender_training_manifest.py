"""Tests for the Blender-reference LoRA training record (T-0477, DL-33).

DL-33 accepts a LoRA for Blender references when it is trained on pictures
licensed MIT, CC0, CC-BY or CC-BY-SA, and its manifest lists every picture
plus the training settings. These tests pin the Blender policy and manifest
check, and that the default 2D-pipeline loader is unchanged.
"""

from __future__ import annotations

import copy
import hashlib
import json
import pathlib
import sys

import pytest

from lora_train.blender_manifest import (
    BlenderManifestError,
    blender_license_allowed,
    load_blender_manifest,
)
from lora_train.manifest import load_corpus

LORA_DIR = pathlib.Path(__file__).parent.parent
REPO_ROOT = LORA_DIR.parent.parent.parent
CORPUS_PATH = LORA_DIR / "corpus.json"
STYLE_MANIFEST = LORA_DIR / "blender_training_manifest.json"
SHA = "a" * 64


def _picture(i: int = 1, **over) -> dict:
    p = {
        "id": f"pic-{i}",
        "source": f"https://example.org/pic{i}",
        "author": "Some Author",
        "license": "CC0",
        "sha256": SHA,
    }
    p.update(over)
    return p


def _manifest(pictures=None, **over) -> dict:
    m = {
        "manifest_version": "1",
        "pictures": pictures if pictures is not None else [_picture()],
        "training_settings": {"resolution": 1024, "num_epochs": 10},
    }
    m.update(over)
    return m


def _write(tmp_path, data) -> pathlib.Path:
    p = tmp_path / "m.json"
    p.write_text(json.dumps(data), encoding="utf-8")
    return p


# --- default loader unchanged -------------------------------------------


def test_default_loader_still_refuses_mit(tmp_path):
    data = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
    data["refs"][0]["license"] = "MIT"
    with pytest.raises(ValueError):
        load_corpus(_write(tmp_path, data))


def test_default_loader_still_accepts_pd_old(tmp_path):
    data = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
    data["refs"][0]["license"] = "PD-old"
    load_corpus(_write(tmp_path, data))


def test_default_loader_policy_name_default_is_same(tmp_path):
    assert load_corpus(CORPUS_PATH, policy="default") == load_corpus(CORPUS_PATH)


def test_unknown_policy_raises(tmp_path):
    with pytest.raises(ValueError, match="policy"):
        load_corpus(CORPUS_PATH, policy="nonsense")


def test_corpus_json_passes_both_policies():
    load_corpus(CORPUS_PATH)
    load_corpus(CORPUS_PATH, policy="blender")


def test_blender_policy_on_loader_accepts_mit(tmp_path):
    data = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
    data["refs"][0]["license"] = "MIT"
    load_corpus(_write(tmp_path, data), policy="blender")


def test_blender_policy_on_loader_refuses_pd_old(tmp_path):
    data = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
    data["refs"][0]["license"] = "PD-old"
    with pytest.raises(ValueError):
        load_corpus(_write(tmp_path, data), policy="blender")


def test_allowed_licenses_field_cannot_widen_default(tmp_path):
    data = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
    data["refs"][0]["license"] = "MIT"
    data["allowed_licenses"] = ["MIT"]
    with pytest.raises(ValueError):
        load_corpus(_write(tmp_path, data))


# --- Blender license policy ---------------------------------------------


@pytest.mark.parametrize(
    "lic",
    ["MIT", "CC0", "CC0-1.0", "CC-BY-4.0", "CC-BY-3.0", "CC-BY-SA-4.0", "CC-BY-SA-3.0",
     "CC-BY-2.0", "CC-BY-SA-2.5"],
)
def test_blender_policy_accepts(lic):
    assert blender_license_allowed(lic)


@pytest.mark.parametrize(
    "lic",
    ["CC-BY-NC-4.0", "CC-BY-NC-SA-4.0", "CC-BY-ND-4.0", "CC-BY-NC-ND-4.0", "PD-old",
     "PD-old-70-1923", "CC-BY", "CC-BY-SA", "CC-BY-", "CC-BY-x", "GPL-3.0", "", "mit",
     "unknown", "CC-BY-4.0 ", "PD"],
)
def test_blender_policy_refuses(lic):
    assert not blender_license_allowed(lic)


# --- Blender manifest ---------------------------------------------------


def test_minimal_manifest_loads(tmp_path):
    m = load_blender_manifest(_write(tmp_path, _manifest()))
    assert len(m.pictures) == 1


def test_any_count_above_zero_no_notes_any_ids(tmp_path):
    pics = [_picture(i, id=f"weird id {i}") for i in range(1, 4)]
    assert len(load_blender_manifest(_write(tmp_path, _manifest(pics))).pictures) == 3


def test_zero_pictures_refused(tmp_path):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([])))


def test_duplicate_ids_refused(tmp_path):
    with pytest.raises(BlenderManifestError, match="duplicate"):
        load_blender_manifest(_write(tmp_path, _manifest([_picture(1), _picture(2, id="pic-1")])))


@pytest.mark.parametrize("lic", ["CC-BY-NC-4.0", "PD-old", "CC-BY", "weird"])
def test_bad_license_refused(tmp_path, lic):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([_picture(license=lic)])))


def test_allowed_licenses_field_cannot_widen_blender(tmp_path):
    data = _manifest([_picture(license="PD-old")], allowed_licenses=["PD-old"])
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data))


@pytest.mark.parametrize("key", ["id", "source", "license", "sha256"])
def test_missing_picture_field_refused(tmp_path, key):
    pic = _picture()
    del pic[key]
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([pic])))


def test_missing_author_and_uploader_refused(tmp_path):
    pic = _picture()
    del pic["author"]
    with pytest.raises(BlenderManifestError, match="author"):
        load_blender_manifest(_write(tmp_path, _manifest([pic])))


def test_uploader_counts_as_author(tmp_path):
    pic = _picture()
    del pic["author"]
    pic["uploader"] = "SomeUploader"
    load_blender_manifest(_write(tmp_path, _manifest([pic])))


def test_blank_author_refused(tmp_path):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([_picture(author="  ")])))


@pytest.mark.parametrize("sha", [None, "abc", "A" * 64, "g" * 64])
def test_bad_sha_refused(tmp_path, sha):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([_picture(sha256=sha)])))


def test_commons_file_becomes_page_address(tmp_path):
    pic = _picture()
    del pic["source"]
    pic["commons_file"] = "File:Moscow, Narkomfin building 01.jpg"
    m = load_blender_manifest(_write(tmp_path, _manifest([pic])))
    assert m.pictures[0].source == (
        "https://commons.wikimedia.org/wiki/File:Moscow,_Narkomfin_building_01.jpg"
    )


def test_commons_file_without_prefix_refused(tmp_path):
    pic = _picture()
    del pic["source"]
    pic["commons_file"] = "Moscow.jpg"
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([pic])))


def test_bare_picture_list_without_settings_refused(tmp_path):
    data = _manifest()
    del data["training_settings"]
    with pytest.raises(BlenderManifestError, match="settings"):
        load_blender_manifest(_write(tmp_path, data))


def test_empty_settings_refused(tmp_path):
    with pytest.raises(BlenderManifestError, match="settings"):
        load_blender_manifest(_write(tmp_path, _manifest(training_settings={})))


def _pointer_manifest(tmp_path, pics_sha=None, cfg_sha=None):
    pics = tmp_path / "pics.json"
    pics.write_text(json.dumps({"pictures": [_picture()]}), encoding="utf-8")
    cfg = tmp_path / "cfg.toml"
    cfg.write_text("[train]\nresolution = 1024\n", encoding="utf-8")
    return {
        "manifest_version": "1",
        "pictures_file": {
            "path": "pics.json",
            "sha256": pics_sha or hashlib.sha256(pics.read_bytes()).hexdigest(),
        },
        "training_settings_file": {
            "path": "cfg.toml",
            "sha256": cfg_sha or hashlib.sha256(cfg.read_bytes()).hexdigest(),
        },
    }


def test_pointers_with_matching_sha_load(tmp_path):
    m = load_blender_manifest(_write(tmp_path, _pointer_manifest(tmp_path)))
    assert len(m.pictures) == 1


def test_pointer_sha_mismatch_refused(tmp_path):
    with pytest.raises(BlenderManifestError, match="sha256"):
        load_blender_manifest(_write(tmp_path, _pointer_manifest(tmp_path, pics_sha=SHA)))
    with pytest.raises(BlenderManifestError, match="sha256"):
        load_blender_manifest(_write(tmp_path, _pointer_manifest(tmp_path, cfg_sha=SHA)))


def test_pointer_without_sha_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    del data["training_settings_file"]["sha256"]
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data))


def test_pointer_missing_file_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    data["pictures_file"]["path"] = "nope.json"
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data))


def test_pointer_bad_license_in_pointed_file_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    pics = tmp_path / "pics.json"
    pics.write_text(json.dumps({"pictures": [_picture(license="PD-old")]}), encoding="utf-8")
    data["pictures_file"]["sha256"] = hashlib.sha256(pics.read_bytes()).hexdigest()
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data))


def test_manifest_not_mutated_and_unknown_version_refused(tmp_path):
    data = _manifest()
    snapshot = copy.deepcopy(data)
    load_blender_manifest(_write(tmp_path, data))
    assert data == snapshot
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest(manifest_version="99")))


# --- the committed style-LoRA manifest ----------------------------------


def test_style_manifest_passes_and_points_at_unchanged_files():
    m = load_blender_manifest(STYLE_MANIFEST)
    raw = json.loads(STYLE_MANIFEST.read_text(encoding="utf-8"))
    assert raw["pictures_file"]["path"] == "corpus.json"
    assert raw["training_settings_file"]["path"] == "training_config.toml"
    corpus = load_corpus(CORPUS_PATH)
    assert [p.id for p in m.pictures] == [r.id for r in corpus.refs]
    assert all(p.source.startswith("https://commons.wikimedia.org/wiki/File:") for p in m.pictures)


# --- usable from tools/asset-gate without the training packages ----------


def test_usable_from_asset_gate():
    sys.path.insert(0, str(REPO_ROOT / "tools" / "asset-gate" / "src"))
    try:
        from asset_gate.lora_manifest import check_blender_training_manifest
    finally:
        sys.path.pop(0)
    ok = check_blender_training_manifest(STYLE_MANIFEST)
    assert ok.passed, ok.reason
    bad = check_blender_training_manifest(STYLE_MANIFEST.parent / "missing.json")
    assert not bad.passed

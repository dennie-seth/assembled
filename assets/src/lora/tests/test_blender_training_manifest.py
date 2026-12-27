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
import subprocess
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
SETTINGS = {
    "model": {"base_checkpoint": "base.safetensors"},
    "train": {"resolution": 1024, "learning_rate": 1e-4, "num_epochs": 10},
    "network": {"rank": 16},
}
CFG_TOML = (
    '[model]\nbase_checkpoint = "b.safetensors"\n[train]\nresolution = 1024\n'
    "learning_rate = 1e-4\nmax_steps = 100\n[network]\nrank = 8\n"
)


def _picture(i: int = 1, **over) -> dict:
    p = {
        "id": f"pic-{i}",
        "source_url": f"https://example.org/pic{i}",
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
        "training_settings": copy.deepcopy(SETTINGS),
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


@pytest.mark.parametrize("key", ["id", "source_url", "license", "sha256"])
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
    del pic["source_url"]
    pic["commons_file"] = "File:Moscow, Narkomfin building 01.jpg"
    m = load_blender_manifest(_write(tmp_path, _manifest([pic])))
    assert m.pictures[0].source == (
        "https://commons.wikimedia.org/wiki/File:Moscow,_Narkomfin_building_01.jpg"
    )


def test_commons_file_without_prefix_refused(tmp_path):
    pic = _picture()
    del pic["source_url"]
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
    cfg.write_text(CFG_TOML, encoding="utf-8")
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
    m = load_blender_manifest(_write(tmp_path, _pointer_manifest(tmp_path)), root=tmp_path)
    assert len(m.pictures) == 1


def test_pointer_sha_mismatch_refused(tmp_path):
    with pytest.raises(BlenderManifestError, match="sha256"):
        data = _pointer_manifest(tmp_path, pics_sha=SHA)
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)
    with pytest.raises(BlenderManifestError, match="sha256"):
        data = _pointer_manifest(tmp_path, cfg_sha=SHA)
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_pointer_without_sha_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    del data["training_settings_file"]["sha256"]
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_pointer_missing_file_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    data["pictures_file"]["path"] = "nope.json"
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_pointer_bad_license_in_pointed_file_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    pics = tmp_path / "pics.json"
    pics.write_text(json.dumps({"pictures": [_picture(license="PD-old")]}), encoding="utf-8")
    data["pictures_file"]["sha256"] = hashlib.sha256(pics.read_bytes()).hexdigest()
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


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
    """Fresh interpreter: lora_train is not installed or on the path, only asset_gate."""
    code = (
        "import sys\n"
        f"sys.path.insert(0, {str(REPO_ROOT / 'tools' / 'asset-gate' / 'src')!r})\n"
        "from asset_gate.lora_manifest import check_blender_training_manifest\n"
        f"ok = check_blender_training_manifest({str(STYLE_MANIFEST)!r})\n"
        "assert ok.passed, ok.reason\n"
        "assert not check_blender_training_manifest('/nonexistent/m.json').passed\n"
    )
    # -I -S: isolated and without site-packages, so the editable lora_train install
    # is not importable; only the wrapper's source-tree fallback can find it.
    r = subprocess.run([sys.executable, "-I", "-S", "-c", code], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


# --- fix round 1 ----------------------------------------------------------


@pytest.mark.parametrize("lic", ["CC-BY-SA-99.9", "CC-BY-0", "CC-BY-4.1", "CC-BY-SA-3", "CC-BY-10"])
def test_invented_versions_refused(lic):
    assert not blender_license_allowed(lic)


@pytest.mark.parametrize("v", ["1.0", "2.0", "2.1", "2.5", "3.0", "4.0"])
def test_real_versions_accepted(v):
    assert blender_license_allowed(f"CC-BY-{v}")
    assert blender_license_allowed(f"CC-BY-SA-{v}")


@pytest.mark.parametrize(
    "url", ["ftp://x.org/a", "javascript:alert(1)", "https://", "http:///p", "example.org/a", " "]
)
def test_bad_source_url_refused(tmp_path, url):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([_picture(source_url=url)])))


def test_old_source_key_no_longer_read(tmp_path):
    pic = _picture()
    pic["source"] = pic.pop("source_url")
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([pic])))


@pytest.mark.parametrize("name", ["File:", "File:   ", "File: .jpg "[:6]])
def test_commons_file_needs_title(tmp_path, name):
    pic = _picture()
    del pic["source_url"]
    pic["commons_file"] = name
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([pic])))


def test_source_url_and_commons_file_must_agree(tmp_path):
    ok = _picture(
        source_url="https://commons.wikimedia.org/wiki/File:A_b.jpg", commons_file="File:A b.jpg"
    )
    load_blender_manifest(_write(tmp_path, _manifest([ok])))
    bad = _picture(
        source_url="https://commons.wikimedia.org/wiki/File:Other.jpg", commons_file="File:A b.jpg"
    )
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([bad])))


def _settings(**edits):
    s = copy.deepcopy(SETTINGS)
    for path, val in edits.items():
        sec, key = path.split("__")
        if val is KeyError:
            s.get(sec, {}).pop(key, None)
        else:
            s.setdefault(sec, {})[key] = val
    return s


@pytest.mark.parametrize(
    "bad",
    [
        {"train": {}},
        {"corpus": {"refs": []}},
        _settings(model__base_checkpoint=KeyError),
        _settings(train__resolution=KeyError),
        _settings(train__learning_rate=KeyError),
        _settings(train__num_epochs=KeyError),
        _settings(network__rank=KeyError),
        _settings(model__base_checkpoint="  "),
        _settings(train__resolution=0),
        _settings(train__resolution=True),
        _settings(train__learning_rate=-1.0),
        _settings(train__num_epochs="10"),
        _settings(network__rank=0),
    ],
)
def test_incomplete_settings_refused(tmp_path, bad):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest(training_settings=bad)))


def test_max_steps_can_replace_num_epochs(tmp_path):
    s = _settings(train__num_epochs=KeyError, train__max_steps=500)
    load_blender_manifest(_write(tmp_path, _manifest(training_settings=s)))


def test_pictures_and_pictures_file_together_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    data["pictures"] = [_picture(license="PD-old")]
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_settings_and_settings_file_together_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    data["training_settings"] = copy.deepcopy(SETTINGS)
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_pointed_file_with_both_pictures_and_refs_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    pics = tmp_path / "pics.json"
    pics.write_text(
        json.dumps({"pictures": [_picture()], "refs": [_picture(license="PD-old")]}),
        encoding="utf-8",
    )
    data["pictures_file"]["sha256"] = hashlib.sha256(pics.read_bytes()).hexdigest()
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_absolute_pointer_path_refused(tmp_path):
    data = _pointer_manifest(tmp_path)
    data["pictures_file"]["path"] = str(tmp_path / "pics.json")
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_pointer_leaving_root_refused(tmp_path):
    root = tmp_path / "root"
    root.mkdir()
    data = _pointer_manifest(tmp_path)  # files live in tmp_path, outside root
    mpath = root / "m.json"
    for k, v in (("pictures_file", "../pics.json"), ("training_settings_file", "../cfg.toml")):
        data[k]["path"] = v
    mpath.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(mpath, root=root)


def test_pointer_symlink_escaping_root_refused(tmp_path):
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    data = _pointer_manifest(outside)
    (root / "link").symlink_to(outside)
    data["pictures_file"]["path"] = "link/pics.json"
    data["training_settings_file"]["path"] = "link/cfg.toml"
    mpath = root / "m.json"
    mpath.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(mpath, root=root)


def test_sha_with_trailing_newline_refused(tmp_path):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([_picture(sha256=SHA + "\n")])))
    data = _pointer_manifest(tmp_path)
    data["pictures_file"]["sha256"] += "\n"
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


def test_unreadable_pointer_path_is_a_failed_check(tmp_path):
    data = _pointer_manifest(tmp_path)
    data["pictures_file"]["path"] = "a\u0000b.json"
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, data), root=tmp_path)


@pytest.mark.parametrize(
    "url",
    [
        "https:// /",
        "https://bad host/a",
        "https://example.org:abc/a",
        "https://example.org:99999/a",
        "http://[bad/a",
        "https://example.org/a b",
        "https://example.org/a\tb",
        "https://example.org/a\x00b",
        "https://-bad.org/a",
        "https://bad..org/a",
    ],
)
def test_unusable_source_url_refused(tmp_path, url):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest([_picture(source_url=url)])))


@pytest.mark.parametrize(
    "url",
    [
        "https://example.org/wiki/Café",
        "https://example.org/wiki/%D0%BF%D1%80",
        "http://example.org:8080/a?b=c",
        "https://commons.wikimedia.org/wiki/File:A_b.jpg",
    ],
)
def test_good_source_url_accepted(tmp_path, url):
    load_blender_manifest(_write(tmp_path, _manifest([_picture(source_url=url)])))


@pytest.mark.parametrize(
    "bad",
    [
        _settings(train__num_epochs=True, train__max_steps=500),
        _settings(train__num_epochs=4, train__max_steps=-1),
        _settings(train__num_epochs=4, train__max_steps="500"),
        _settings(train__num_epochs=float("inf")),
        _settings(train__num_epochs=KeyError, train__max_steps=float("inf")),
        _settings(train__learning_rate=float("inf")),
        _settings(train__resolution=float("nan")),
        _settings(network__rank=float("inf")),
    ],
)
def test_wrong_or_infinite_numbers_refused(tmp_path, bad):
    with pytest.raises(BlenderManifestError):
        load_blender_manifest(_write(tmp_path, _manifest(training_settings=bad)))


# --- the optional `credits` mapping (T-0478) ------------------------------


def test_manifest_without_credits_has_an_empty_mapping(tmp_path):
    assert load_blender_manifest(_write(tmp_path, _manifest())).credits == {}


def test_credits_mapping_is_loaded(tmp_path):
    credits = {"pic-1": {"author": "Artem Svetlov"}}
    m = load_blender_manifest(_write(tmp_path, _manifest(credits=credits)))
    assert m.credits == {"pic-1": {"author": "Artem Svetlov"}}


def test_credits_mapping_accepts_title_author_or_both(tmp_path):
    pics = [_picture(1), _picture(2), _picture(3)]
    credits = {
        "pic-1": {"title": "T"},
        "pic-2": {"author": "A"},
        "pic-3": {"title": "T", "author": "A"},
    }
    m = load_blender_manifest(_write(tmp_path, _manifest(pics, credits=credits)))
    assert m.credits == credits


@pytest.mark.parametrize(
    "credits",
    [
        {"pic-unknown": {"title": "T"}},
        {"pic-1": {}},
        {"pic-1": {"title": ""}},
        {"pic-1": {"author": "  "}},
        {"pic-1": {"title": 3}},
        {"pic-1": {"colour": "red"}},
        {"pic-1": {"title": "T", "colour": "red"}},
        {"pic-1": "T"},
        ["pic-1"],
        "pic-1",
        None,
    ],
)
def test_bad_credits_mapping_refused(tmp_path, credits):
    with pytest.raises(BlenderManifestError, match="credits"):
        load_blender_manifest(_write(tmp_path, _manifest(credits=credits)))


def test_picture_remembers_where_its_author_came_from(tmp_path):
    def without_author(i: int, **extra) -> dict:
        return {k: v for k, v in _picture(i).items() if k != "author"} | extra

    pics = [
        _picture(1),
        without_author(2, uploader="Up"),
        without_author(3, attribution="Att / Wikimedia Commons"),
    ]
    m = load_blender_manifest(_write(tmp_path, _manifest(pics)))
    assert [p.author_from for p in m.pictures] == ["author", "uploader", "attribution"]


def test_committed_manifest_credits_name_exactly_the_five_differing_credits():
    raw = json.loads(STYLE_MANIFEST.read_text(encoding="utf-8"))
    assert set(raw["credits"]) == {"ref_004", "ref_026", "ref_027", "ref_028", "ref_035"}
    assert all(set(v) == {"author"} for v in raw["credits"].values())

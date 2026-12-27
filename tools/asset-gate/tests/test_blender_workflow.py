"""ComfyUI workflow vs. the Blender record (T-0480, DL-33 "Generated references").

The gate already checks that a workflow file matches its recorded sha256
(T-0478). These tests cover what is *inside* the file: the models it loads, the
images it loads, its positive prompt and its seed must be what the record says,
and a ControlNet or a model/image loader the check does not know must fail.

Workflows are tiny made-up API-format dicts built in-process.
"""

# ruff: noqa: E501

from __future__ import annotations

import copy
import json

import pytest

from asset_gate.blender_workflow import check_workflow
from test_blender_files import build, fails_naming, run, sha, write_sidecar

CKPT = "sd_xl_base_1.0.safetensors"
LORA = "x.safetensors"
IPA = "ip-adapter-plus_sdxl_vit-h.safetensors"
CLIP_V = "CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors"
POS = "a plain grey wall"
NEG = "blurry, text, watermark"
WF = "assets/src/blender/wf.json"


def make_wf(
    ckpt=CKPT, loras=(LORA,), extras=(IPA,), images=("a.png",), pos=POS, neg=NEG, seed=7, **_
) -> dict:
    n: dict = {"1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": ckpt}}}
    i = 10
    for name in loras:
        n[str(i)] = {"class_type": "LoraLoader", "inputs": {"lora_name": name, "model": ["1", 0], "clip": ["1", 1], "strength_model": 0.7, "strength_clip": 0.7}}
        i += 1
    for name in extras:
        cls = "CLIPVisionLoader" if name == CLIP_V else "IPAdapterModelLoader"
        key = "clip_name" if name == CLIP_V else "ipadapter_file"
        n[str(i)] = {"class_type": cls, "inputs": {key: name}}
        i += 1
    for name in images:
        n[str(i)] = {"class_type": "LoadImage", "inputs": {"image": name}}
        i += 1
    n["3"] = {"class_type": "CLIPTextEncode", "inputs": {"text": pos, "clip": ["1", 1]}}
    n["4"] = {"class_type": "CLIPTextEncode", "inputs": {"text": neg, "clip": ["1", 1]}}
    n["5"] = {"class_type": "EmptyLatentImage", "inputs": {"width": 64, "height": 64, "batch_size": 1}}
    n["6"] = {"class_type": "KSampler", "inputs": {"seed": seed, "steps": 20, "cfg": 7.0, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0, "model": ["1", 0], "positive": ["3", 0], "negative": ["4", 0], "latent_image": ["5", 0]}}
    n["8"] = {"class_type": "SaveImage", "inputs": {"filename_prefix": "t", "images": ["6", 0]}}
    return n


def make_ref(**kw) -> dict:
    lora = kw.get("lora", {"path": f"assets/final/lora/{LORA}", "sha256": "2" * 64})
    return {
        "prompt": kw.get("prompt", POS),
        "seed": kw.get("seed", 7),
        "base_model": {"name": CKPT, "license": "OpenRAIL++-M", "sha256": "3" * 64},
        "lora": lora,
        "other_models": kw.get("other_models", [{"name": IPA}]),
        "input_images": kw.get(
            "input_images",
            [{"sha256": "4" * 64, "workflow_input": "a.png", "record": {"kind": "picture", "sha256": "4" * 64}}],
        ),
    }


def check(wf, ref=None) -> list[str]:
    data = wf if isinstance(wf, bytes) else json.dumps(wf).encode()
    return check_workflow(ref or make_ref(), data, WF)


def problems(wf, ref=None) -> str:
    out = check(wf, ref)
    assert out, "expected a failure"
    return " | ".join(out)


def test_matching_workflow_passes():
    assert check(make_wf()) == []


# ------------------------------------------------------------------ models


def test_extra_lora_in_workflow_fails_and_is_named():
    assert "other.safetensors" in problems(make_wf(loras=(LORA, "other.safetensors")))


def test_extra_checkpoint_in_workflow_fails_and_is_named():
    wf = make_wf()
    wf["20"] = {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "sneaky.ckpt"}}
    assert "sneaky.ckpt" in problems(wf)


def test_extra_model_in_workflow_fails_and_is_named():
    assert CLIP_V in problems(make_wf(extras=(IPA, CLIP_V)))


def test_model_in_record_but_not_in_workflow_fails_and_is_named():
    assert IPA in problems(make_wf(extras=()))


def test_lora_in_record_but_not_in_workflow_fails():
    assert LORA in problems(make_wf(loras=()))


def test_workflow_lora_with_record_lora_null_fails():
    assert LORA in problems(make_wf(), make_ref(lora=None))


def test_different_checkpoint_fails_naming_both():
    msg = problems(make_wf(ckpt="other_base.safetensors"))
    assert "other_base.safetensors" in msg and CKPT in msg


def test_subfolder_in_workflow_matches_record_file_name():
    assert check(make_wf(ckpt=f"sdxl/{CKPT}", loras=(f"style\\{LORA}",), extras=(f"ipadapter/{IPA}",))) == []


def test_unconnected_loader_still_counts():
    wf = make_wf()
    # nothing refers to node 30: it is present but not connected to the output
    wf["30"] = {"class_type": "LoraLoader", "inputs": {"lora_name": "orphan.safetensors"}}
    assert "orphan.safetensors" in problems(wf)


# ------------------------------------------------------------------ images


def test_two_loaders_one_recorded_fails():
    assert "b.png" in problems(make_wf(images=("a.png", "b.png")))


def test_recorded_image_with_no_loader_fails():
    assert "a.png" in problems(make_wf(images=()))


def test_loader_matched_to_a_different_workflow_input_fails():
    assert "c.png" in problems(make_wf(images=("c.png",)))


def test_two_loaders_of_the_same_file_are_ambiguous():
    msg = problems(make_wf(images=("a.png", "a.png")))
    assert "ambiguous" in msg and "a.png" in msg


def test_two_records_with_the_same_workflow_input_are_ambiguous():
    entry = {"sha256": "4" * 64, "workflow_input": "a.png", "record": {"kind": "picture", "sha256": "4" * 64}}
    msg = problems(make_wf(), make_ref(input_images=[entry, copy.deepcopy(entry)]))
    assert "ambiguous" in msg and "a.png" in msg


def test_contradicting_records_for_one_workflow_input_fail():
    a = {"sha256": "4" * 64, "workflow_input": "a.png", "record": {"kind": "picture", "sha256": "4" * 64}}
    b = {"sha256": "5" * 64, "workflow_input": "a.png", "record": {"kind": "picture", "sha256": "5" * 64}}
    assert "a.png" in problems(make_wf(), make_ref(input_images=[a, b]))


def test_record_whose_outer_and_inner_sha_differ_fails():
    e = {"sha256": "4" * 64, "workflow_input": "a.png", "record": {"kind": "picture", "sha256": "5" * 64}}
    assert "a.png" in problems(make_wf(), make_ref(input_images=[e]))


def test_record_without_a_valid_record_fails():
    e = {"sha256": "4" * 64, "workflow_input": "a.png", "record": None}
    assert "a.png" in problems(make_wf(), make_ref(input_images=[e]))


def test_loader_image_from_a_link_fails():
    wf = make_wf()
    wf["40"] = {"class_type": "LoadImage", "inputs": {"image": ["1", 0]}}
    assert "40" in problems(wf)


def test_image_loader_subfolder_must_match_the_whole_workflow_input():
    assert "refs/a.png" in problems(make_wf(images=("refs/a.png",)))
    assert check(make_wf(images=("refs\\a.png",)), make_ref(input_images=[img("refs/a.png")])) == []


def test_load_image_mask_counts_as_an_image_loader():
    wf = make_wf(images=())
    wf["50"] = {"class_type": "LoadImageMask", "inputs": {"image": "m.png", "channel": "alpha"}}
    assert "m.png" in problems(wf)


def test_no_images_recorded_and_none_loaded_passes():
    assert check(make_wf(images=()), make_ref(input_images=[])) == []


# ------------------------------------------------------- prompt and seed


def test_different_positive_prompt_fails():
    assert "prompt" in problems(make_wf(pos="something else"))


def test_negative_prompt_in_the_record_is_not_accepted_as_positive():
    msg = problems(make_wf(), make_ref(prompt=NEG))
    assert "negative" in msg


def test_swapped_positive_and_negative_fails():
    assert "prompt" in problems(make_wf(pos=NEG, neg=POS))


def test_different_seed_fails_naming_both():
    msg = problems(make_wf(seed=8))
    assert "seed" in msg and "8" in msg and "7" in msg


def test_seed_zero_is_a_seed():
    assert check(make_wf(seed=0), make_ref(seed=0)) == []


def test_boolean_seed_is_not_a_seed():
    assert "seed" in problems(make_wf(seed=True), make_ref(seed=1))


def test_advanced_sampler_uses_noise_seed():
    wf = make_wf()
    s = wf["6"]
    s["class_type"] = "KSamplerAdvanced"
    s["inputs"]["noise_seed"] = s["inputs"].pop("seed")
    assert check(wf) == []
    s["inputs"]["noise_seed"] = 9
    assert "seed" in problems(wf)


def test_second_sampler_with_another_seed_fails():
    wf = make_wf()
    wf["7"] = copy.deepcopy(wf["6"])
    wf["7"]["inputs"]["seed"] = 99
    assert "99" in problems(wf)


def test_workflow_without_a_sampler_fails():
    wf = make_wf()
    del wf["6"]
    wf["8"]["inputs"]["images"] = ["5", 0]
    assert "sampler" in problems(wf)


def test_seed_from_a_primitive_node_is_followed():
    wf = make_wf()
    wf["60"] = {"class_type": "PrimitiveInt", "inputs": {"value": 7}}
    wf["6"]["inputs"]["seed"] = ["60", 0]
    assert check(wf) == []
    wf["60"]["inputs"]["value"] = 8
    assert "seed" in problems(wf)


def test_prompt_through_a_conditioning_node_is_followed():
    wf = make_wf()
    wf["70"] = {"class_type": "ConditioningCombine", "inputs": {"conditioning_1": ["3", 0], "conditioning_2": ["3", 0]}}
    wf["6"]["inputs"]["positive"] = ["70", 0]
    assert check(wf) == []


def test_positive_prompt_not_traceable_fails():
    wf = make_wf()
    wf["6"]["inputs"]["positive"] = ["5", 0]
    assert "positive" in problems(wf)


# --------------------------------------------------- ControlNet / unsupported


@pytest.mark.parametrize("cls", ["ControlNetLoader", "DiffControlNetLoader", "ControlNetApplyAdvanced", "SomeControlnetThing"])
def test_controlnet_node_fails_even_when_record_is_silent(cls):
    wf = make_wf()
    wf["80"] = {"class_type": cls, "inputs": {}}
    msg = problems(wf)
    assert "ControlNet" in msg and cls in msg


def test_unknown_node_naming_a_model_file_is_not_supported_and_named():
    wf = make_wf()
    wf["90"] = {"class_type": "MysteryModelLoader", "inputs": {"weights": "m.safetensors"}, "_meta": {"title": "My Loader"}}
    msg = problems(wf)
    assert "not supported" in msg and "MysteryModelLoader" in msg and "90" in msg


def test_unknown_node_naming_an_image_file_is_not_supported():
    wf = make_wf()
    wf["91"] = {"class_type": "FancyImageLoader", "inputs": {"path": "pics/x.PNG"}}
    msg = problems(wf)
    assert "not supported" in msg and "FancyImageLoader" in msg


def test_unknown_node_without_files_is_fine():
    wf = make_wf()
    wf["92"] = {"class_type": "ImageScale", "inputs": {"upscale_method": "area", "width": 8, "height": 8, "crop": "disabled", "image": ["6", 0]}}
    assert check(wf) == []


def test_prompt_text_ending_in_a_file_extension_is_not_a_file():
    assert check(make_wf(pos="saved as wall.png"), make_ref(prompt="saved as wall.png")) == []


# ------------------------------------------------- FIX ROUND 1 (PR 470)


def img(name, sha_="4" * 64):
    return {"sha256": sha_, "workflow_input": name, "record": {"kind": "picture", "sha256": sha_}}


def with_node(cls, inputs, nid="95", **extra):
    wf = make_wf()
    wf[nid] = {"class_type": cls, "inputs": inputs, **extra}
    return wf


@pytest.mark.parametrize(
    "cls,inputs",
    [
        ("IPAdapterUnifiedLoader", {"preset": "PLUS (high strength)"}),
        ("Power Lora Loader (rgthree)", {"lora": "x.safetensors"}),
        ("SomethingNew", {"content": "x.safetensors"}),
        ("SomethingNew", {}),
        ("CLIPTextEncodeSDXL", {"text_g": "a", "text_l": "a"}),
    ],
)
def test_unlisted_node_types_are_not_supported_whatever_their_inputs(cls, inputs):
    msg = problems(with_node(cls, inputs))
    assert "not supported" in msg and cls in msg and "95" in msg


@pytest.mark.parametrize("cls", ["VAEDecode", "VAEEncode", "VAEEncodeForInpaint", "EmptyLatentImage", "EmptyImage", "ImageScale", "ImageScaleBy", "ImageCrop", "ImageCompositeMasked", "ImagePadForOutpaint", "ImageInvert", "ImageToMask", "MaskToImage", "GrowMask", "SetLatentNoiseMask", "LatentUpscale", "LatentUpscaleBy", "SaveImage", "PreviewImage", "CLIPSetLastLayer", "ConditioningZeroOut", "ConditioningSetMask", "IPAdapter", "IPAdapterAdvanced", "PrimitiveInt", "PrimitiveString"])
def test_listed_nodes_that_load_nothing_pass(cls):
    assert check(with_node(cls, {"width": 8})) == []


@pytest.mark.parametrize("value", ["x.safetensors", ["a", "m.PNG"], {"k": {"v": "w.ckpt"}}, "a.png [input]"])
def test_file_name_in_a_listed_node_that_loads_nothing_fails(value):
    msg = problems(with_node("ImageScale", {"width": value}))
    assert "ImageScale" in msg and "95" in msg


def test_filename_prefix_of_save_nodes_is_exempt():
    wf = make_wf()
    wf["8"]["inputs"]["filename_prefix"] = "out.png"
    assert check(wf) == []


@pytest.mark.parametrize("text", ["embedding:bad", "EMBEDDING:Bad", "a, Embedding:x, b"])
def test_embedding_in_any_text_node_fails(text):
    wf = make_wf()
    wf["97"] = {"class_type": "CLIPTextEncode", "inputs": {"text": text, "clip": ["1", 1]}}
    assert "embedding" in problems(wf)
    assert "embedding" in problems(make_wf(neg=text))
    assert "embedding" in problems(make_wf(pos=text), make_ref(prompt=text))


def test_embedding_text_through_a_link_fails():
    wf = make_wf()
    wf["98"] = {"class_type": "PrimitiveString", "inputs": {"value": "embedding:x"}}
    wf["97"] = {"class_type": "CLIPTextEncode", "inputs": {"text": ["98", 0], "clip": ["1", 1]}}
    assert "embedding" in problems(wf)


def test_image_name_is_compared_whole_not_by_file_name():
    msg = problems(make_wf(images=("draft/a.png",)), make_ref(input_images=[img("approved/a.png")]))
    assert "draft/a.png" in msg
    both = [img("left/a.png"), img("right/a.png", "5" * 64)]
    assert check(make_wf(images=("left/a.png", "right/a.png")), make_ref(input_images=both)) == []


def test_input_suffix_is_dropped_other_suffixes_fail():
    assert check(make_wf(images=("a.png [input]",))) == []
    assert "[output]" in problems(make_wf(images=("a.png [output]",)))
    assert "[temp]" in problems(make_wf(images=("a.png [temp]",)))


def loader_with(is_changed, in_inputs=False):
    wf = make_wf()
    node = next(n for n in wf.values() if n["class_type"] == "LoadImage")
    (node["inputs"] if in_inputs else node)["is_changed"] = is_changed
    return wf


@pytest.mark.parametrize("in_inputs", [False, True])
def test_is_changed_hash_must_equal_the_record(in_inputs):
    assert check(loader_with("4" * 64, in_inputs)) == []
    assert check(loader_with(["4" * 64], in_inputs)) == []
    assert "is_changed" in problems(loader_with("5" * 64, in_inputs))
    assert "is_changed" in problems(loader_with(["5" * 64], in_inputs))
    assert "is_changed" in problems(loader_with("nonsense", in_inputs))


def test_swapping_checkpoint_and_lora_between_loaders_fails():
    assert problems(make_wf(ckpt=LORA, loras=(CKPT,)))


def test_role_sets_are_compared_apart():
    ref = make_ref(other_models=[{"name": IPA}, {"name": CKPT}])
    assert CKPT in problems(make_wf(), ref)


def test_same_file_name_on_two_paths_is_ambiguous():
    assert "ambiguous" in problems(make_wf(loras=("a/x.safetensors", "b/x.safetensors")))


def test_two_records_of_one_role_with_one_name_are_ambiguous():
    ref = make_ref(other_models=[{"name": IPA}, {"name": f"sub/{IPA}"}])
    assert "ambiguous" in problems(make_wf(), ref)


def test_linked_value_is_not_believed_from_any_node():
    wf = make_wf()
    wf["60"] = {"class_type": "SomeOtherNode", "inputs": {"value": 7}}
    wf["6"]["inputs"]["seed"] = ["60", 0]
    assert "seed" in problems(wf)


@pytest.mark.parametrize("link", [["999", 0], ["60", 1], ["60", -1], ["60", True]])
def test_links_must_point_to_an_existing_node_and_slot(link):
    wf = make_wf()
    wf["60"] = {"class_type": "PrimitiveInt", "inputs": {"value": 7}}
    wf["6"]["inputs"]["seed"] = link
    assert "seed" in problems(wf)


def test_conditioning_link_to_a_bad_slot_fails():
    wf = make_wf()
    wf["6"]["inputs"]["positive"] = ["3", 1]
    assert "positive" in problems(wf)


def test_shared_nodes_do_not_make_the_walk_exponential():
    from asset_gate.blender_workflow import _Check

    wf = make_wf()
    prev = "3"
    for i in range(200, 216):  # 16 nodes: enough to show doubling, harmless if it happens
        wf[str(i)] = {"class_type": "ConditioningCombine", "inputs": {"conditioning_1": [prev, 0], "conditioning_2": [prev, 0]}}
        prev = str(i)
    c = _Check(make_ref(), wf, WF)
    assert c.texts([prev, 0]) == (POS,)  # one text, not 2**16 copies
    assert c.visits == 17  # each node once
    wf["6"]["inputs"]["positive"] = [prev, 0]
    assert check(wf) == []


# ---------------------------------------------------------- bad files


def test_not_json_fails_and_says_so():
    msg = problems(b"this is { not json")
    assert "not JSON" in msg and WF in msg


def test_not_utf8_fails_and_says_so():
    assert "not JSON" in problems(b"\xff\xfe\x00")


@pytest.mark.parametrize("doc", [[], "text", 5, None, {}, {"1": 5}, {"1": {"inputs": {}}}, {"1": {"class_type": "X"}}, {"nodes": [], "links": []}])
def test_json_in_another_shape_fails_and_says_so(doc):
    assert "not a ComfyUI workflow" in problems(json.dumps(doc).encode())


def test_wf_stub_from_the_old_fixtures_fails():
    assert "not a ComfyUI workflow" in problems(b'{"wf": 1}')


# ----------------------------------------------- through check_blender_files


def swap_workflow(repo, rec, wf, *, ref=0):
    g = rec["generated_references"][ref]
    data = json.dumps(wf)
    g["workflow_sha256"] = repo.write(g["workflow_path"], data)
    return g


def test_blender_record_check_passes_with_matching_workflow(tmp_path):
    repo, rec = build(tmp_path)
    assert run(repo, rec).passed


def test_blender_record_check_fails_on_a_wrong_model_in_workflow(tmp_path):
    repo, rec = build(tmp_path)
    g = rec["generated_references"][0]
    swap_workflow(repo, rec, make_wf(loras=("x.safetensors", "bad.safetensors"), images=("a.png",), pos=g["prompt"], seed=g["seed"]))
    fails_naming(run(repo, rec), WF, "bad.safetensors")


def test_blender_record_check_reaches_nested_references(tmp_path):
    repo, rec = build(tmp_path)
    nested = rec["generated_references"][0]["input_images"][0]["record"]
    swap_workflow_nested = json.dumps(make_wf(loras=("y.safetensors",), images=("d.png",), pos=nested["prompt"], seed=8))
    nested["workflow_sha256"] = repo.write(nested["workflow_path"], swap_workflow_nested)
    res = run(repo, rec)
    fails_naming(res, "assets/src/blender/wf_nested.json", "seed")


def test_sweep_fails_a_blender_record_with_a_controlnet(tmp_path):
    from asset_gate.generator import sweep_provenance_generator_resolvable

    repo, rec = build(tmp_path)
    g = rec["generated_references"][0]
    wf = make_wf(pos=g["prompt"], seed=g["seed"], loras=("x.safetensors",))
    wf["80"] = {"class_type": "ControlNetLoader", "inputs": {"control_net_name": "cn.safetensors"}}
    swap_workflow(repo, rec, wf)
    write_sidecar(repo, rec)
    results = sweep_provenance_generator_resolvable(repo.root / "assets", repo.root)
    assert any(not r.passed and "ControlNet" in r.reason for r in results)


def test_sha_helper_is_used():
    assert sha(b"") == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"


# ------------------------------------------------------------------ fix round 2


def test_deleted_negative_node_fails():
    wf = make_wf()
    del wf["4"]
    assert "'4'" in problems(wf)


def test_link_to_output_99_fails():
    wf = make_wf()
    wf["6"]["inputs"]["model"] = ["1", 99]
    assert "99" in problems(wf)


def test_real_multi_output_links_pass():
    wf = make_wf()
    wf["10"]["inputs"]["model"] = ["1", 2]  # CheckpointLoaderSimple has 3 outputs
    assert check(wf) == []


def test_lora_loader_has_two_outputs():
    wf = make_wf()
    wf["6"]["inputs"]["model"] = ["10", 2]
    assert "output 2" in problems(wf)


def test_link_to_save_node_fails():
    wf = make_wf()
    wf["5"]["inputs"]["extra"] = ["8", 0]
    assert "output 0" in problems(wf)


def test_file_name_shaped_link_in_no_load_node_fails():
    wf = make_wf()
    wf["5"]["inputs"]["extra"] = ["x.png", 0]
    assert "x.png" in problems(wf)


def test_negative_not_traceable_to_text_fails():
    wf = make_wf()
    wf["6"]["inputs"]["negative"] = ["5", 0]
    assert "negative" in problems(wf)


def test_negative_missing_fails():
    wf = make_wf()
    del wf["6"]["inputs"]["negative"]
    assert "negative" in problems(wf)


def _average(strength_link=True) -> dict:
    wf = make_wf()
    wf["30"] = {
        "class_type": "ConditioningAverage",
        "inputs": {
            "conditioning_to": ["3", 0],
            "conditioning_from": ["3", 0],
            "conditioning_to_strength": ["31", 0] if strength_link else 0.5,
        },
    }
    wf["31"] = {"class_type": "PrimitiveFloat", "inputs": {"value": 0.5}}
    wf["6"]["inputs"]["positive"] = ["30", 0]
    return wf


def test_linked_strength_is_not_a_prompt():
    assert check(_average()) == []


def test_combine_needs_both_prompt_inputs():
    wf = make_wf()
    wf["30"] = {"class_type": "ConditioningCombine", "inputs": {"conditioning_1": ["3", 0]}}
    wf["6"]["inputs"]["positive"] = ["30", 0]
    assert "positive" in problems(wf)


def test_average_needs_to_and_from():
    wf = _average(False)
    del wf["30"]["inputs"]["conditioning_from"]
    assert "positive" in problems(wf)


def test_zero_out_on_positive_path_fails():
    wf = make_wf()
    wf["30"] = {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["3", 0]}}
    wf["6"]["inputs"]["positive"] = ["30", 0]
    assert "ConditioningZeroOut" in problems(wf)


def test_zero_out_inside_combine_on_positive_fails():
    wf = make_wf()
    wf["30"] = {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["3", 0]}}
    wf["31"] = {
        "class_type": "ConditioningCombine",
        "inputs": {"conditioning_1": ["3", 0], "conditioning_2": ["30", 0]},
    }
    wf["6"]["inputs"]["positive"] = ["31", 0]
    assert "ConditioningZeroOut" in problems(wf)


def test_zero_out_on_negative_side_is_fine():
    wf = make_wf()
    wf["30"] = {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}}
    wf["6"]["inputs"]["negative"] = ["30", 0]
    assert check(wf) == []

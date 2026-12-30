"""Write the source record of the hero's idle sheet (DL-33 "Provenance").

python assets/src/blender/make_record.py --blender <path to blender> --blender-archive <its zip>

Run it after build_hero_idle.py --check, with the same Blender and Python. Hashes, versions, the
prompt, the seed and the frame changes are read from the files and tools themselves.
"""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
import PIL
from PIL import Image

from build_hero_idle import FRAMES, OUT, ROOT, SHEET, commands, same_pixels
from palette_from_picture import APPROVED

sys.path.insert(0, str(ROOT / "tools/asset-gate/src"))
from asset_gate.art import check_frame_consistency  # noqa: E402

SRC = "assets/src/blender"
SCRIPTS = [
    "hero_materials.py",
    "hero_measurements.json",
    "body.py",
    "kit.py",
    "stage.py",
    "animate.py",
    "pixelize.py",
    "build_hero_idle.py",
    "palette_from_picture.py",
    "make_record.py",
]
PICTURE = f"{SRC}/reference/front_32.png"
WORKFLOW = f"{SRC}/reference/front_32.workflow.json"
PALETTE = "assets/final/palette/hero_signal_tower_palette.json"
MANIFEST = "assets/src/lora/blender_training_manifest.json"
LORA = "assets/final/lora/soviet_brutalism_style_v1.safetensors"
# MIT pictures whose shapes were modelled for an earlier test hero and are reused here.
# File in the Fluent Emoji repository, its sha256, what it was used for.
FLUENT = (
    "https://github.com/microsoft/fluentui-emoji/blob/1ffb34c752ecf5d402f04cfb4b392c77f57c54bc/"
)
DIRECT = [
    (
        "assets/Person%20standing/Default/3D/person_standing_3d_default.png",
        "1388e0f9fe7fcb37caf52198c603b7f554ee1b9ded985ff35a300ca685064df1",
        "layout of the trunk and arm joints",
    ),
    (
        "assets/Person%20walking/Default/3D/person_walking_3d_default.png",
        "9e5dc4f30210bc45592f31bdccd602865f560e5a0a59b4a738a368b784f63364",
        "layout of the leg joints",
    ),
    (
        "assets/Coat/3D/coat_3d.png",
        "36b2c4951a94dbe7a39b88bcceabcd925eec2b40ca65675f9897acc29980705b",
        "coat profile",
    ),
    (
        "assets/Detective/Default/3D/detective_3d_default.png",
        "5d5457e74d826d1981eb510bc34c8f1755aacfb7be2d9e28512b0e8a9aeecb68",
        "upturned collar, whose shape was adapted into the hood",
    ),
    (
        "assets/Hiking%20boot/3D/hiking_boot_3d.png",
        "cdcf337be36e1430398611d610344134dc1a4ce8901b566729ad6f36683446a6",
        "boots: shaft, toe, laces and lugged sole",
    ),
    (
        "assets/Gloves/3D/gloves_3d.png",
        "fe00785b8204bad28c84700d07cfec0f3946d9f9f12329519d8ca8308b06a368",
        "hands: thick fingers and ribbed cuff",
    ),
    (
        "assets/Ninja/Default/3D/ninja_3d_default.png",
        "05d7d5f5a483de8d3dbc670e4dc647d2c69f45fb71c10586aa31bdbebfc7f76b",
        "head shape under the hood",
    ),
    (
        "assets/Goggles/3D/goggles_3d.png",
        "c6c8e32ac46a45604745697d52f345ec5199b6a9f980c409aeebe3619e90f1ae",
        "one-piece goggles",
    ),
    (
        "assets/Military%20helmet/3D/military_helmet_3d.png",
        "25b7b0dfa4f20dc59131d1611c2d52c89bee81c5286da4473484cfa1f4d2d6f1",
        "helmet dome and brim",
    ),
]
CELL, FPS = (64, 48), 8
ARM_C = (0.072, 0.112)  # CHR-1, comfy_client.provenance_sidecar.ARM_C_BENCHMARK
NOTE = (
    "Paths are relative to the repo. The hero is designed after the picture in "
    "generated_references. The parts named in direct_references were first modelled for an earlier "
    "test hero from MIT pictures by Microsoft, and are reused with the proportions of the hero "
    "picture; those pictures are not stored in the repo. The idle motion was written by hand for "
    "the first test character, which DL-33 allows. That character was judged by eye against "
    "assets/src/character/master_sheets/player_master_sheet_T0336.png and does not ship. The rig "
    "still has small rest-pose offsets from it: depth of the spine, shoulder, knee and ankle "
    "joints, height of the ball and toe joints, start of the clavicle, bend of the hanging arm. "
    "The scripts also keep its light bands and part of its cloth and collision settings. These "
    "are rig and render settings set by hand; none was measured from a picture. Body proportions "
    "come from hero_measurements.json, and no visible part or colour of that character is used. "
    "No random numbers are used, so seeds is empty. The colours "
    "that hero.py gives to materials are labels for pixelize.py and do not reach the sheet. "
    "comfyui_version is the version installed when the picture was made: the installation was "
    "cloned on 2026-08-02 and not updated since. The picture file carries its own workflow, equal "
    "to workflow_path. The LoRA was used at strength 0.7. foot_length in hero_measurements.json is "
    "an estimate; its note gives a second reading. The head is 1.3 times the measured size, so "
    "that the goggles read at 40 pixels. Dennie chose green goggles, not a shade: #00b004 is "
    "measured from the picture."
)


def sha(rel):
    return hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()


def lora_sha():
    """The hash of the weights, whether Git LFS fetched them or left a pointer."""
    head = (ROOT / LORA).read_bytes()[:200]
    pointer = re.search(rb"oid sha256:([0-9a-f]{64})", head)
    return pointer[1].decode() if pointer else sha(LORA)


def frame_changes():
    sheet = Image.open(ROOT / SHEET)
    width, height = CELL
    if sheet.size != (width * FRAMES, height):
        sys.exit(f"{SHEET} is {sheet.size}")
    cells = [sheet.crop((i * width, 0, (i + 1) * width, height)) for i in range(FRAMES)]
    ratios = []
    for a, b in zip(cells, cells[1:] + cells[:1], strict=True):  # the last pair closes the loop
        result = check_frame_consistency(a, b, background_index=0, max_delta_ratio=1.0)
        ratios.append(float(result.details["ratio"]))
    return [min(ratios), max(ratios)]


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--blender", required=True, help="the Blender program that made the sheet")
    ap.add_argument("--blender-archive", required=True, help="the official archive it came from")
    args = ap.parse_args()
    about = subprocess.run([args.blender, "--version"], capture_output=True, text=True).stdout
    embedded = json.loads(Image.open(ROOT / PICTURE).info["prompt"])
    workflow = json.loads((ROOT / WORKFLOW).read_text(encoding="utf-8"))
    if workflow != embedded:
        sys.exit("the workflow file differs from the one inside the picture")
    if sha(PICTURE) != APPROVED:
        sys.exit("a new picture needs its own ComfyUI version, model and note in this file")
    built = ROOT / OUT / "player_idle.png"
    if not built.is_file() or not same_pixels(built, ROOT / SHEET):
        sys.exit("run build_hero_idle.py --check first: the last build is not the committed sheet")
    sampler = next(n for n in workflow.values() if n["class_type"] == "KSampler")["inputs"]
    changes = frame_changes()
    record = {
        "origin": "blender",
        "blender_version": re.search(r"Blender (\S+)", about)[1],
        "blender_build_hash": re.search(r"build hash: (\S+)", about)[1],
        "blender_archive_sha256": hashlib.sha256(
            Path(args.blender_archive).read_bytes()
        ).hexdigest(),
        "generator": f"{SRC}/hero.py",
        "generator_hash": sha(f"{SRC}/hero.py"),
        "scripts": [{"path": f"{SRC}/{s}", "sha256": sha(f"{SRC}/{s}")} for s in SCRIPTS],
        "command": commands(),
        "python_packages": {
            "python": sys.version.split()[0],
            "numpy": np.__version__,
            "pillow": PIL.__version__,
        },
        "seeds": [],
        "direct_references": [
            {
                "source_url": FLUENT + path,
                "license": "MIT",
                "license_text_path": f"{SRC}/reference/LICENSE-fluentui-emoji.txt",
                "sha256": digest,
                "used_for": used_for,
            }
            for path, digest, used_for in DIRECT
        ],
        "generated_references": [
            {
                "path": PICTURE,
                "sha256": sha(PICTURE),
                "used_for": "design, proportions and colours",
                "comfyui_version": "0.29.0",
                "workflow_path": WORKFLOW,
                "workflow_sha256": sha(WORKFLOW),
                "prompt": workflow[sampler["positive"][0]]["inputs"]["text"],
                "seed": sampler["seed"],
                "base_model": {
                    "name": "sd_xl_base_1.0.safetensors",
                    "license": "OpenRAIL++-M",
                    "sha256": "31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b",
                },
                "lora": {"path": LORA, "sha256": lora_sha()},
                "other_models": [],
                "input_images": [],
            }
        ],
        "lora_training": [
            {
                "lora_sha256": lora_sha(),
                "manifest_path": MANIFEST,
                "manifest_sha256": sha(MANIFEST),
            }
        ],
        "motion_source": {"kind": "project", "script": f"{SRC}/animate.py"},
        "motion_class": "idle",
        "layout": {"cols": FRAMES, "rows": 1, "cell_w": CELL[0], "cell_h": CELL[1], "fps": FPS},
        "frame_delta_range": changes,
        "arm_c_benchmark": list(ARM_C),
        "beats_arm_c_benchmark": changes[1] <= ARM_C[1],
        "palette_source": {"file": PALETTE, "taken_from": sha(PICTURE), "world": "Signal Tower"},
        "palette_sha256": sha(PALETTE),
        "palette_status": {"status": "final", "decided_by": "Dennie, 2026-12-26 (DL-34)"},
        "palette_exception": {
            "colour": "#00b004",
            "index": 15,
            "use": "goggle lens",
            "status": "decided",
            "allowed_by": "DL-34",
        },
        "project_drawings": [],
        "output_sha256": sha(SHEET),
        "run_id": "blender-hero-idle-2026-12-30",
        "note": NOTE,
    }
    target = (ROOT / SHEET).with_suffix(".provenance.json")
    target.write_text(
        json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n"
    )
    print("RECORD_OK", target.relative_to(ROOT), "commands write to", OUT)


if __name__ == "__main__":
    main()

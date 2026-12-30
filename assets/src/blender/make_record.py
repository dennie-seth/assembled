"""Write the source record of the hero's idle sheet (DL-33 "Provenance").

python assets/src/blender/make_record.py --blender <path to blender> --blender-archive <its zip>

Run it after build_hero_idle.py --check, with the same Python. Hashes, versions, the prompt, the
seed and the frame changes are read from the files and tools themselves.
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

from build_hero_idle import OUT, ROOT, SHEET, commands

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
FRAMES, CELL, FPS = 12, (64, 48), 8
ARM_C = (0.072, 0.112)  # CHR-1, comfy_client.provenance_sidecar.ARM_C_BENCHMARK
NOTE = (
    "Paths are relative to the repo. No random numbers are used, so seeds is empty. The colours "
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
    assert sheet.size == (width * FRAMES, height), sheet.size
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
    assert workflow == embedded, "the workflow file differs from the one inside the picture"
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
        "direct_references": [],
        "generated_references": [
            {
                "path": PICTURE,
                "sha256": sha(PICTURE),
                "used_for": "shape, proportions and colours",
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

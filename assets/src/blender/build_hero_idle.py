"""Build the hero's idle sheet from nothing: model, animation, render, reduction.

python assets/src/blender/build_hero_idle.py --blender <path to blender> [--check]

Writes to assets/out/blender/ (not committed). --check compares the new sheet with the committed one
pixel by pixel and fails if they differ. Run it with the versions named in the sheet's record.
"""

import argparse
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
SHEET = "assets/final/character/blender/player_idle.png"
OUT = "assets/out/blender"
FRAMES = 12
COMMANDS = [
    "blender -b --factory-startup --python-exit-code 1 -P assets/src/blender/hero.py "
    "-- {out}/hero.blend",
    "blender -b --factory-startup {out}/hero.blend --python-exit-code 1 "
    "-P assets/src/blender/animate.py "
    "-- idle {out}/raw --yaw=20",
    "python assets/src/blender/pixelize.py {out}/raw/idle {out}/player_idle.png --view y20 "
    "--palette assets/final/palette/hero_signal_tower_palette.json",
]


def commands(out=OUT):
    return [c.format(out=out) for c in COMMANDS]


def same_pixels(a, b):
    a, b = Image.open(a), Image.open(b)
    return (
        a.mode == b.mode
        and a.size == b.size
        and a.getpalette() == b.getpalette()
        and a.info.get("transparency") == b.info.get("transparency")
        and np.array_equal(np.asarray(a), np.asarray(b))
    )


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--blender", required=True, help="path to the Blender program")
    ap.add_argument("--check", action="store_true", help="compare with the committed sheet")
    args = ap.parse_args()
    tools = {"blender": [args.blender], "python": [sys.executable, "-B"]}
    out = ROOT / OUT
    for old in [*out.glob("raw/idle/*.png"), out / "hero.blend", out / "player_idle.png"]:
        old.unlink(missing_ok=True)
    renders = [out / f"raw/idle/y20_{i:02d}.png" for i in range(FRAMES)]
    wanted = [[out / "hero.blend"], renders, [out / "player_idle.png"]]
    for command, made in zip(commands(), wanted, strict=True):
        print(">", command, flush=True)
        name, *rest = command.split()
        done = subprocess.run([*tools[name], *rest], cwd=ROOT, capture_output=True, text=True)
        folder = made[0].parent
        extra = set(folder.glob("*.png")) - set(made) if made is renders else set()
        if done.returncode or extra or not all(f.is_file() for f in made):
            sys.exit(f"{done.stdout}\n{done.stderr}\nFAILED: {command}")
    if args.check:
        if not same_pixels(out / "player_idle.png", ROOT / SHEET):
            sys.exit(f"DIFFERENT: the rebuilt sheet does not match {SHEET}")
        print(f"IDENTICAL: the rebuilt sheet matches {SHEET}")


if __name__ == "__main__":
    main()

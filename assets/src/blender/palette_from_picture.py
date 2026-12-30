"""Check that every colour of the hero's palette comes from the approved picture (DL-34).

python assets/src/blender/palette_from_picture.py

A slot is the median colour of the pixels near one brightness percentile inside one region of the
picture. The goggle lens is the median of the most vivid pixels in the goggle region.
"""

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
PALETTE = HERE.parents[1] / "final" / "palette" / "hero_signal_tower_palette.json"
PICTURE = HERE / "reference" / "front_32.png"
APPROVED = "2e7ef71d82284469c28b1dd3bb2d91aa9285f216d3e08239e585fed7f18b8a60"  # DL-34
# Slot names by index, as DL-34 lists them.
ORDER = [
    "transparent",
    "lines",
    "boots-dark",
    "dark-parts",
    "trousers-dark",
    "coat-dark",
    "gloves",
    "boots-light",
    "helmet-dark",
    "coat-mid",
    "trousers-light",
    "helmet-mid",
    "coat-light",
    "helmet-light",
    "coat-lightest",
    "goggle-lens",
]

# (left, top, right, bottom) in the picture: palette slot name -> brightness percentile
REGIONS = {
    (320, 300, 510, 880): {"coat-dark": 2, "coat-mid": 12, "coat-light": 40, "coat-lightest": 98},
    (350, 40, 470, 85): {"helmet-dark": 8, "helmet-mid": 50, "helmet-light": 92},
    (340, 950, 540, 1000): {"trousers-dark": 25, "trousers-light": 75},
    (345, 1035, 390, 1120): {"boots-dark": 60, "boots-light": 95},
    (350, 205, 420, 250): {"gloves": 70},
    (430, 130, 455, 195): {"lines": 5, "dark-parts": 85},
}
LENS = (330, 110, 425, 165)


def crop(picture, box):
    left, top, right, bottom = box
    return picture[top:bottom, left:right].reshape(-1, 3)


def as_hex(colour):
    return "#{:02x}{:02x}{:02x}".format(*tuple(int(v) for v in colour))


def colours():
    picture = np.asarray(Image.open(PICTURE).convert("RGB")).astype(float)
    found = {}
    for box, slots in REGIONS.items():
        px = crop(picture, box)
        px = px[np.argsort(px @ np.array([0.3, 0.59, 0.11]))]
        half = max(4, len(px) // 60)
        for name, percentile in slots.items():
            i = int(percentile / 100 * (len(px) - 1))
            found[name] = as_hex(np.median(px[max(0, i - half) : i + half], 0))
    px = crop(picture, LENS)
    vivid = np.argsort(px.max(1) - px.min(1))[-max(9, len(px) // 12) :]
    found["goggle-lens"] = as_hex(np.median(px[vivid], 0))
    found["transparent"] = found["lines"]
    return found


def problems(slots, found):
    """Differences between a palette's slots and the 16 expected ones, in file order."""
    wrong = []
    if len(slots) != len(ORDER):
        wrong.append(f"{len(slots)} slots, expected {len(ORDER)}")
    for i, (slot, name) in enumerate(zip(slots, ORDER)):
        got = (slot["index"], slot["name"], slot["hex"])
        if type(slot["index"]) is not int or got != (i, name, found[name]):
            wrong.append(f"slot {i}: {got}, expected {(i, name, found[name])}")
    return wrong


def main():
    if hashlib.sha256(PICTURE.read_bytes()).hexdigest() != APPROVED:
        sys.exit(f"{PICTURE.name} is not the picture approved in DL-34")
    wrong = problems(json.loads(PALETTE.read_text(encoding="utf-8"))["slots"], colours())
    if wrong:
        sys.exit("\n".join(wrong))
    print(f"PALETTE_OK all {len(ORDER)} slots match the picture")


if __name__ == "__main__":
    main()

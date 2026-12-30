"""Check that every colour of the hero's palette comes from the approved picture (DL-34).

python assets/src/blender/palette_from_picture.py

A slot is the median colour of the pixels near one brightness percentile inside one region of the
picture. The goggle lens is the median of the most vivid pixels in the goggle region.
"""

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
PALETTE = HERE.parents[1] / "final" / "palette" / "hero_signal_tower_palette.json"
PICTURE = HERE / "reference" / "front_32.png"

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


def main():
    found = colours()
    slots = json.loads(PALETTE.read_text(encoding="utf-8"))["slots"]
    wrong = [
        f"{s['name']}: {s['hex']}, picture {found.get(s['name'])}"
        for s in slots
        if s["hex"] != found.get(s["name"])
    ]
    print("\n".join(wrong) if wrong else f"PALETTE_OK {len(slots)} slots match the picture")
    return bool(wrong)


if __name__ == "__main__":
    sys.exit(main())

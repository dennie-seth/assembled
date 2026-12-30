"""Reduce the 12x Blender renders of one clip to a game-size indexed sprite sheet.

python assets/src/blender/pixelize.py <raw>/idle <sheet>.png --view y20 --palette <palette>.json

Every sprite pixel is a slot of the palette, chosen by material and light band. No dithering, no
blur, 1-bit alpha. Slot 0 is the transparent background.
"""

import argparse
import glob
import json
import os

import numpy as np
from PIL import Image

from hero_materials import LABELS, SLOTS, WEIGHT

CELL = (64, 48)  # sprite cell, as in stage.py
SS = 12  # render pixels per sprite pixel, as in stage.py
BANDS = [
    (0.40, 0.45, 0.56),
    (0.74, 0.79, 0.84),
    (1.06, 1.05, 1.0),
]  # shadow, mid and light factors, as in kit.toon


def lin(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def enc(c):
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.clip(c, 0, 1) ** (1 / 2.4) - 0.055)


def rgb(h):
    return np.array([int(h[i : i + 2], 16) / 255 for i in (1, 3, 5)])


def lab(c):
    m = np.cbrt(
        lin(c)
        @ np.array([[0.4122, 0.2119, 0.0883], [0.5363, 0.6807, 0.2817], [0.0514, 0.1074, 0.6300]])
    )
    return m @ np.array(
        [[0.2105, 1.978, 0.0259], [0.7936, -2.4286, 0.7828], [-0.0041, 0.4506, -0.8087]]
    )


# entries: one per material and light band; the lens is lit from inside and has one band only
ENTRY = {}
for m in LABELS:
    for b in (2,) if m == "lens" else range(3):
        ENTRY[m, b] = len(ENTRY)
ENTRY["lens", 0] = ENTRY["lens", 1] = 0
COUNT = 3 * len(LABELS) - 2
DARKER = np.arange(COUNT)  # the same material one band down
for (m, b), i in ENTRY.items():
    if b and m != "lens":
        DARKER[i] = ENTRY[m, b - 1]
# how each rendered colour is recognised, and the entry it counts for
COLS, WTS, OUT = [], [], []
for m, h in LABELS.items():
    for b in (2,) if m == "lens" else range(3):
        COLS.append(enc(np.clip(lin(rgb(h)) * (1 if m == "lens" else np.array(BANDS[b])), 0, 1)))
        WTS.append(WEIGHT.get(m, 1))
        OUT.append(
            ENTRY[m, max(0, b - (m in ("lining", "seam")))]
        )  # lining and seams sit in the shade
LC, WTS, OUT = lab(np.array(COLS)), np.array(WTS), np.array(OUT)


def neighbours(on):
    p = np.pad(on, 1)
    return p[:-2, 1:-1], p[2:, 1:-1], p[1:-1, :-2], p[1:-1, 2:]


def reduce_frame(path):
    """-> (entry per sprite pixel, visible mask)"""
    a = np.asarray(Image.open(path).convert("RGBA"), np.float32) / 255
    a[(a[..., 0] > 0.85) & (a[..., 1] > 0.97) & (a[..., 2] > 0.85), :3] = rgb(
        LABELS["lens"]
    )  # lens glint counts as lens
    if a.shape[:2] != (CELL[1] * SS, CELL[0] * SS):
        raise ValueError(f"{path}: {a.shape[1]}x{a.shape[0]} is not a 12x render of one cell")
    H, W = CELL[1], CELL[0]
    al = a[..., 3] > 0.5
    q = np.round(a[..., :3] * 255).astype(np.int64)
    code = (q[..., 0] << 16) | (q[..., 1] << 8) | q[..., 2]
    u, inv = np.unique(code[al], return_inverse=True)
    uc = np.stack([u >> 16, (u >> 8) & 255, u & 255], 1) / 255
    near = ((lab(uc)[:, None] - LC[None]) ** 2).sum(-1).argmin(1)[inv]
    votes = np.zeros((H * W, COUNT), np.float32)
    cov = np.zeros(H * W, np.float32)
    yy, xx = np.nonzero(al)
    cell = (yy // SS) * W + xx // SS
    np.add.at(votes, (cell, OUT[near]), WTS[near])
    np.add.at(cov, cell, 1)
    idx = votes.argmax(1).reshape(H, W)
    on = (cov / SS**2 >= 0.42).reshape(H, W)
    # drop lone specks, close pinholes
    nb = sum(x.astype(int) for x in neighbours(on))
    on = (on & (nb > 0)) | (~on & (nb == 4) & (cov.reshape(H, W) > 0))
    # drop loose clusters of fewer than four pixels
    seen = np.zeros_like(on)
    for y0, x0 in zip(*np.nonzero(on)):
        if seen[y0, x0]:
            continue
        st, comp = [(y0, x0)], []
        seen[y0, x0] = True
        while st:
            y, x = st.pop()
            comp.append((y, x))
            for y1 in range(max(0, y - 1), min(H, y + 2)):
                for x1 in range(max(0, x - 1), min(W, x + 2)):
                    if on[y1, x1] and not seen[y1, x1]:
                        seen[y1, x1] = True
                        st.append((y1, x1))
        if len(comp) < 4:
            for c in comp:
                on[c] = False
    # dark edge on the silhouette: same material one band down; the lens stays lit
    n = neighbours(on)
    edge = on & ~(n[0] & n[1] & n[2] & n[3]) & (idx != ENTRY["lens", 2])
    return np.where(edge, DARKER[idx], idx), on


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("raw")
    ap.add_argument("sheet")
    ap.add_argument("--view", default="y20")
    ap.add_argument("--palette", required=True)
    A = ap.parse_args()
    slots = sorted(json.load(open(A.palette, encoding="utf8"))["slots"], key=lambda s: s["index"])
    index = {s["name"]: s["index"] for s in slots}
    remap = np.zeros(COUNT, np.uint8)
    for (m, b), i in ENTRY.items():
        if not (m == "lens" and b < 2):
            remap[i] = index[SLOTS[m][b]]
    files = sorted(glob.glob(os.path.join(A.raw, A.view + "_*.png")))
    assert files, f"no renders in {A.raw}"
    frames = [np.where(on, remap[idx], 0).astype(np.uint8) for idx, on in map(reduce_frame, files)]
    im = Image.fromarray(np.concatenate(frames, 1), "P")
    im.putpalette([int(s["hex"][i : i + 2], 16) for s in slots for i in (1, 3, 5)])
    os.makedirs(os.path.dirname(os.path.abspath(A.sheet)), exist_ok=True)
    im.save(A.sheet, transparency=0, optimize=True)
    print("SHEET_OK", A.sheet, len(frames), "frames", im.size)


if __name__ == "__main__":
    main()

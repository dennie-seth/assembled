#!/usr/bin/env python3
"""T-0437 evidence: a labeled draw-order render for the standing idle, now rooted on
the canonical rig's two-point shoulder/pelvis attach.

Same technique `gen_draw_order_audit_T0436.py` uses for the reference lunge: replay
the actual paint loop (`char_gen.draw_order_audit_T0436`, not a re-print of
`rig.*.z`) against one frame of `char_gen.idle_cycle.build_placements_at`, label every
part with its REALIZED draw rank and published z, and print the contested-pixel
audit alongside it.

Labels (T-0542): each label is anchored on a pixel its part really wins in the
finished picture (`realized_owner`, the same paint order as the audit). Label boxes
never overlap each other or the caption and stay inside the picture; a box that had
to move away from its anchor is joined to it by a thin line. A part without a visible
pixel gets no label and is named in the output.

Writes:
    docs/assets/evidence/T-0437/idle_draw_order.png

Tests: the logic it calls (`char_gen.idle_cycle`, `char_gen.draw_order_audit_T0436`)
is covered by `tests/test_idle_canonical_rig.py::TestDrawOrderIsRealizedFromPixels`,
and the label layout by `tests/test_idle_draw_order_labels.py`.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from char_gen import idle_cycle
from char_gen.draw_order_audit_T0436 import (
    canvas_geometry,
    contested_pairs,
    part_alpha_masks,
    realized_draw_rank,
    realized_owner,
)

OUT_DIR = Path(__file__).resolve().parents[3] / "docs" / "assets" / "evidence" / "T-0437"

BG = (28, 28, 34, 255)
LABEL_BG = (0, 0, 0, 170)
LABEL_FG = (255, 255, 255, 255)
LINE_FG = (255, 255, 255, 200)
PAD = 2
# Free-space search for a label that cannot stay at its anchor: offsets nearest first.
_DX_STEP = 40
_DX_STEPS = 8
_DY_STEPS = 40


def flatten_on(img: Image.Image, bg: tuple[int, int, int, int]) -> Image.Image:
    flat = Image.new("RGBA", img.size, bg)
    flat.alpha_composite(img)
    return flat.convert("RGB")


def composite(placements, canvas_size, offset) -> Image.Image:
    canvas = Image.new("RGBA", canvas_size, (0, 0, 0, 0))
    for p in sorted(placements, key=lambda pl: -pl.z):
        dest = (
            round(p.target_xy[0] - p.pivot_px[0] + offset[0]),
            round(p.target_xy[1] - p.pivot_px[1] + offset[1]),
        )
        canvas.alpha_composite(p.image, dest=dest)
    return canvas


def label_anchor(owner: np.ndarray, name: str) -> tuple[int, int] | None:
    """A pixel this part really wins in the finished picture: the winning pixel
    nearest the centroid of the part's winning pixels. The centroid itself can lie off
    the part (a bent limb) or on a part that covers it, so it only chooses among real
    pixels. None when the part has no visible pixel."""
    ys, xs = np.nonzero(owner == name)
    if len(xs) == 0:
        return None
    cx, cy = xs.mean(), ys.mean()
    i = int(np.argmin((xs - cx) ** 2 + (ys - cy) ** 2))
    return (int(xs[i]), int(ys[i]))


def _overlap(a, b) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def _text_size(text: str) -> tuple[tuple[int, int, int, int], int, int]:
    probe = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    tb = probe.textbbox((0, 0), text)
    return tb, tb[2] - tb[0] + 2 * PAD, tb[3] - tb[1] + 2 * PAD


def layout_labels(
    texts: dict[str, str],
    owner: np.ndarray,
    canvas_size: tuple[int, int],
    reserved: tuple = (),
) -> tuple[list[dict], list[str]]:
    """Place one label box per part that has a visible pixel.

    A box starts with its top-left corner at the part's anchor. If that would leave
    the picture or overlap a box already placed (or a `reserved` box), it moves to the
    nearest free spot inside the picture, and a line leads from the box to the anchor.
    A box that still covers its anchor needs no line.
    Returns (labels, names of parts without a visible pixel)."""
    width, height = canvas_size
    labels: list[dict] = []
    skipped: list[str] = []
    placed: list[tuple] = list(reserved)
    anchored = []
    for name in texts:
        anchor = label_anchor(owner, name)
        if anchor is None:
            skipped.append(name)
        else:
            anchored.append((anchor[1], anchor[0], name, anchor))
    for _y, _x, name, anchor in sorted(anchored):
        tb, bw, bh = _text_size(texts[name])
        if bw > width or bh > height:
            raise ValueError(f"label {name!r} is larger than the picture")
        offsets = sorted(
            (
                (dx * _DX_STEP, dy * (bh + 2))
                for dx in range(-_DX_STEPS, _DX_STEPS + 1)
                for dy in range(-_DY_STEPS, _DY_STEPS + 1)
            ),
            key=lambda o: (o[0] ** 2 + o[1] ** 2, o),
        )
        for odx, ody in offsets:
            x0 = min(max(anchor[0] - PAD + odx, 0), width - bw)
            y0 = min(max(anchor[1] - PAD + ody, 0), height - bh)
            box = (x0, y0, x0 + bw, y0 + bh)
            if not any(_overlap(box, other) for other in placed):
                break
        else:
            raise ValueError(f"no free place for label {name!r}")
        placed.append(box)
        on_anchor = box[0] <= anchor[0] <= box[2] and box[1] <= anchor[1] <= box[3]
        line = None
        if not on_anchor:
            start = (min(max(anchor[0], box[0]), box[2]), min(max(anchor[1], box[1]), box[3]))
            line = (start, anchor)
        labels.append({
            "name": name, "anchor": anchor, "box": box, "line": line,
            "text": texts[name], "text_xy": (box[0] + PAD - tb[0], box[1] + PAD - tb[1]),
        })
    return labels, skipped


def report_skipped(skipped: list[str]) -> None:
    for name in skipped:
        print(f"no label for {name}: it has no visible pixel in the finished picture")


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    placements = idle_cycle.build_placements_at(phase=0.0)
    offset, canvas_size = canvas_geometry(placements)
    masks = part_alpha_masks(placements, canvas_size, offset)
    owner = realized_owner(placements, masks)
    ranks = realized_draw_rank(placements)
    pairs = contested_pairs(placements, masks)
    violations = [p for p in pairs if p["resolves_against_z_order"]]

    rendered = composite(placements, canvas_size, offset)
    flat = flatten_on(rendered, BG)
    draw = ImageDraw.Draw(flat, "RGBA")

    caption = (
        f"idle, canonical rig (T-0437) -- realized draw order replayed from the "
        f"paint loop -- {len(pairs)} contested pairs, {len(violations)} resolve "
        f"against the published z-order"
    )
    cap_bbox = draw.textbbox((8, flat.height - 20), caption)
    cap_box = (cap_bbox[0] - 2, cap_bbox[1] - 2, cap_bbox[2] + 2, cap_bbox[3] + 2)

    z_of = {p.name: p.z for p in placements}
    texts = {n: f"{n}  z={z_of[n]} rank={ranks[n]}" for n in masks}
    labels, skipped = layout_labels(texts, owner, canvas_size, reserved=(cap_box,))
    report_skipped(skipped)

    for lb in labels:
        if lb["line"] is not None:
            draw.line(list(lb["line"]), fill=LINE_FG, width=1)
            ax, ay = lb["anchor"]
            draw.ellipse([ax - 2, ay - 2, ax + 2, ay + 2], fill=LINE_FG)
    for lb in labels:
        draw.rectangle(list(lb["box"]), fill=LABEL_BG)
        draw.text(lb["text_xy"], lb["text"], fill=LABEL_FG)
    draw.rectangle(list(cap_box), fill=LABEL_BG)
    draw.text((8, flat.height - 20), caption, fill=LABEL_FG)

    out_path = OUT_DIR / "idle_draw_order.png"
    flat.save(out_path)

    print("ranks:", {k: (v, z_of[k]) for k, v in ranks.items()})
    print("contested pairs:", len(pairs))
    for p in sorted(pairs, key=lambda d: -d["contested_px"]):
        print(
            f"  {p['lower_z_part']} (lower z) vs {p['higher_z_part']} (higher z): "
            f"{p['contested_px']}px contested, lower_wins={p['lower_z_wins']} "
            f"higher_wins={p['higher_z_wins']} "
            f"resolves_against_order={p['resolves_against_z_order']}"
        )
    print("violations:", len(violations))
    print("wrote", out_path, flat.size)


if __name__ == "__main__":
    main()

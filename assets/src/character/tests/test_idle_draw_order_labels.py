"""T-0542: the labels of `docs/assets/evidence/T-0437/idle_draw_order.png`.

Each label sits on its own part: its anchor is a pixel the part really wins in the
finished picture (the same paint order as the audit, `realized_owner`), the label boxes
do not overlap each other and stay inside the picture, and a label that had to move
away from its anchor has a line to it.

The layout comes from `gen_idle_draw_order_T0437.py` (loaded by path, it is a script).
"""
from __future__ import annotations

import importlib.util
from pathlib import Path

import numpy as np
import pytest

from char_gen import idle_cycle
from char_gen.draw_order_audit_T0436 import (
    canvas_geometry,
    part_alpha_masks,
    realized_owner,
)

_SCRIPT = Path(__file__).resolve().parents[1] / "gen_idle_draw_order_T0437.py"
_spec = importlib.util.spec_from_file_location("gen_idle_draw_order_T0437", _SCRIPT)
gen = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gen)

ALL_PARTS = 10


def _frame():
    placements = idle_cycle.build_placements_at(phase=0.0)
    offset, canvas_size = canvas_geometry(placements)
    masks = part_alpha_masks(placements, canvas_size, offset)
    owner = realized_owner(placements, masks)
    return placements, canvas_size, owner


def _overlap(a, b) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


@pytest.fixture(scope="module")
def layout():
    placements, canvas_size, owner = _frame()
    labels, skipped = gen.layout_labels(
        {p.name: f"{p.name}  z={p.z}" for p in placements}, owner, canvas_size
    )
    return labels, skipped, canvas_size, owner


class TestEveryPartHasALabelOnItself:
    def test_all_ten_parts_are_labelled_and_none_skipped(self, layout):
        labels, skipped, _size, _owner = layout
        assert len(labels) == ALL_PARTS
        assert {lb["name"] for lb in labels} == {p.name for p in _frame()[0]}
        assert skipped == []

    def test_each_anchor_is_a_pixel_its_part_wins_in_the_finished_picture(self, layout):
        labels, _skipped, _size, owner = layout
        for lb in labels:
            x, y = lb["anchor"]
            assert owner[y, x] == lb["name"], f"{lb['name']} anchor is owned by {owner[y, x]!r}"


class TestBoxesDoNotCollideAndStayInside:
    def test_boxes_are_inside_the_picture(self, layout):
        labels, _s, (w, h), _o = layout
        for lb in labels:
            x0, y0, x1, y1 = lb["box"]
            assert 0 <= x0 < x1 <= w and 0 <= y0 < y1 <= h, f"{lb['name']} box {lb['box']}"

    def test_no_two_boxes_overlap(self, layout):
        labels, _s, _size, _o = layout
        for i, a in enumerate(labels):
            for b in labels[i + 1:]:
                assert not _overlap(a["box"], b["box"]), f"{a['name']} overlaps {b['name']}"

    def test_a_moved_label_has_a_line_to_its_anchor_and_an_unmoved_one_sits_on_it(self, layout):
        labels, _s, _size, _o = layout
        _check_lines(labels)


def _check_lines(labels):
    for lb in labels:
        x, y = lb["anchor"]
        x0, y0, x1, y1 = lb["box"]
        on_anchor = x0 <= x <= x1 and y0 <= y <= y1
        if lb["line"] is None:
            assert on_anchor, f"{lb['name']} has no line but its box is off its anchor"
        else:
            start, end = lb["line"]
            assert end == (x, y), f"{lb['name']} line does not end on the anchor"
            sx, sy = start
            assert x0 <= sx <= x1 and y0 <= sy <= y1, f"{lb['name']} line starts off its box"


class TestLayoutOnCrowdedInput:
    def test_anchors_a_pixel_apart_still_give_disjoint_boxes_inside_with_lines(self):
        owner = np.full((200, 300), "", dtype=object)
        names = [f"part_{i}" for i in range(6)]
        for i, n in enumerate(names):
            owner[100, 100 + i] = n  # six anchors on neighbouring pixels
        labels, skipped = gen.layout_labels({n: n for n in names}, owner, (300, 200))
        assert skipped == []
        assert len(labels) == 6
        assert any(lb["line"] is not None for lb in labels), "some label had to move"
        _check_lines(labels)
        for i, a in enumerate(labels):
            x0, y0, x1, y1 = a["box"]
            assert 0 <= x0 < x1 <= 300 and 0 <= y0 < y1 <= 200
            for b in labels[i + 1:]:
                assert not _overlap(a["box"], b["box"])

    def test_a_part_without_a_visible_pixel_gets_no_label_and_is_named(self, capsys):
        owner = np.full((100, 200), "", dtype=object)
        owner[50, 50] = "seen"
        labels, skipped = gen.layout_labels({"seen": "seen", "hidden": "hidden"}, owner, (200, 100))
        assert [lb["name"] for lb in labels] == ["seen"]
        assert skipped == ["hidden"]
        gen.report_skipped(skipped)
        assert "hidden" in capsys.readouterr().out

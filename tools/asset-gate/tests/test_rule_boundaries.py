"""Rules of the gate that could be changed without another test noticing.

Each limit is documented as inclusive (or exclusive), so each is checked with a value sitting
exactly on it.
"""

import numpy as np
import pytest
from PIL import Image

from asset_gate.art import (
    check_background_growth,
    check_cell_fit,
    check_orphan_pixels,
    check_pose_fidelity,
    check_region_identity_stability,
)
from asset_gate.audio import (
    check_dc_offset,
    check_integrated_loudness,
    check_loop_seam,
    check_silence_trimmed,
    check_true_peak,
)
from asset_gate.character import (
    IDLE_FRAME_DELTA_CAP,
    _is_well_formed_range,
    check_character_frame_delta_cap,
    compute_image_content_sha256,
)
from asset_gate.transparency import check_background_transparency


def _indexed(arr: np.ndarray, first_colour: tuple[int, int, int] = (0, 0, 0)) -> Image.Image:
    image = Image.fromarray(arr.astype(np.uint8), mode="P")
    image.putpalette([*first_colour, 255, 255, 255, 200, 0, 0] + [0, 0, 0] * 253)
    return image


def test_cell_fit_rejects_a_sheet_wrong_in_only_one_dimension():
    for shape in [(8, 12), (12, 8)]:
        with pytest.raises(ValueError, match="expected 8x8"):
            check_cell_fit(_indexed(np.zeros(shape)), 4, 4, cols=2, rows=2)


def test_cell_fit_lets_sprites_touch_every_outer_edge():
    arr = np.zeros((8, 8))
    arr[0, 1] = arr[7, 1] = arr[1, 0] = arr[1, 7] = 1
    assert all(check_cell_fit(_indexed(arr), 4, 4, cols=2, rows=2))


@pytest.mark.parametrize(
    ("pixel", "cell", "edge"),
    [((1, 4), (0, 1), "left"), ((1, 3), (0, 0), "right"), ((4, 1), (1, 0), "top"),
     ((3, 1), (0, 0), "bottom")],
)
def test_cell_fit_names_the_inner_edge_that_was_touched(pixel, cell, edge):
    arr = np.zeros((8, 8))
    arr[pixel] = 1
    failed = [r.details for r in check_cell_fit(_indexed(arr), 4, 4, cols=2, rows=2) if not r]
    assert failed == [{"cell": cell, "violations": [edge]}]


def test_a_blob_of_exactly_the_threshold_size_is_not_an_orphan():
    arr = np.zeros((8, 8))
    arr[2:4, 2:4] = 1
    assert check_orphan_pixels(_indexed(arr), background_index=0, size_threshold=4)
    assert not check_orphan_pixels(_indexed(arr), background_index=0, size_threshold=5)


def test_pose_fidelity_floor_is_inclusive():
    arr = np.zeros((4, 4))
    arr[0, :2] = 1
    rig = np.zeros((4, 4), dtype=bool)
    rig[0, :4] = True
    assert check_pose_fidelity(_indexed(arr), rig, background_index=0, min_iou=0.5)
    assert not check_pose_fidelity(_indexed(arr), rig, background_index=0, min_iou=0.51)


def test_region_identity_cap_is_inclusive():
    a, b = np.ones((4, 4)), np.ones((4, 4))
    b[:2] = 2
    args = {"background_index": 0, "regions": {"torso": (0, 0, 4, 4)}}
    measured = check_region_identity_stability(
        _indexed(a), _indexed(b), max_histogram_distance=9.0, **args
    ).details["worst_distance"]
    assert measured > 0
    for cap, expected in [(measured, True), (measured - 0.01, False)]:
        result = check_region_identity_stability(
            _indexed(a), _indexed(b), max_histogram_distance=cap, **args
        )
        assert result.passed is expected


def test_background_growth_cap_is_inclusive():
    small, large = np.zeros((4, 4)), np.zeros((4, 4))
    small[0, :2], large[0, :4] = 1, 1
    frames = [_indexed(small), _indexed(large)]
    assert check_background_growth(frames, background_index=0, max_growth_ratio=2.0)
    assert not check_background_growth(frames, background_index=0, max_growth_ratio=1.9)


def test_content_hash_covers_the_palette_as_well_as_the_pixels():
    arr = np.zeros((4, 4))
    arr[1, 1] = 1
    same, recoloured = _indexed(arr), _indexed(arr, first_colour=(9, 9, 9))
    assert same.tobytes() == recoloured.tobytes()
    assert compute_image_content_sha256(same) == compute_image_content_sha256(_indexed(arr))
    assert compute_image_content_sha256(same) != compute_image_content_sha256(recoloured)


@pytest.mark.parametrize("value", [["a", "b"], [0.1, "b"], ["a", 0.1], [None, 0.1]])
def test_a_range_with_any_non_number_is_malformed(value):
    assert _is_well_formed_range(value) is False


def test_fully_transparent_rgba_is_reported_as_empty_not_as_opaque():
    empty = check_background_transparency(Image.new("RGBA", (4, 4), (9, 9, 9, 0)))
    opaque = check_background_transparency(Image.new("RGBA", (4, 4), (9, 9, 9, 255)))
    assert not empty and not opaque
    assert "opaque (a solid-mask" in opaque.reason
    assert "opaque (a solid-mask" not in empty.reason


def test_audio_limits_are_inclusive():
    seam = np.zeros(100)
    seam[-1] = 0.25
    assert check_loop_seam(seam, 1000, threshold=0.25)
    assert not check_loop_seam(seam, 1000, threshold=0.24)

    assert check_dc_offset(np.full(8, 0.25), max_abs_offset=0.25)
    assert not check_dc_offset(np.full(8, -0.25), max_abs_offset=0.24)

    for clip in (np.r_[np.zeros(50), np.ones(100)], np.r_[np.ones(100), np.zeros(50)]):
        assert check_silence_trimmed(clip, 1000, max_silence_s=0.05)
        assert not check_silence_trimmed(clip, 1000, max_silence_s=0.049)


def test_true_peak_limit_is_inclusive_and_silence_has_no_peak():
    clip = np.sin(np.linspace(0, 40, 2000)) * 0.5
    measured = check_true_peak(clip, max_dbtp=0.0).details["peak_dbtp"]
    assert check_true_peak(clip, max_dbtp=measured)
    assert not check_true_peak(clip, max_dbtp=measured - 0.01)
    assert check_true_peak(np.zeros(100)).details["peak_dbtp"] == float("-inf")


def test_loudness_tolerance_is_inclusive():
    class Target:
        target_lufs = 0.0
        tolerance_db = 0.0

    clip = np.sin(np.linspace(0, 4000, 44100)) * 0.3
    target = Target()
    measured = check_integrated_loudness(clip, 44100, "sfx", {"sfx": target})
    target.tolerance_db = abs(measured.details["measured_lufs"])
    assert check_integrated_loudness(clip, 44100, "sfx", {"sfx": target})
    target.tolerance_db -= 0.01
    assert not check_integrated_loudness(clip, 44100, "sfx", {"sfx": target})


@pytest.mark.parametrize("motion_class", ["idle", "unheard-of", None])
def test_idle_frame_delta_cap_is_inclusive(motion_class):
    def check(highest):
        return check_character_frame_delta_cap(
            {"motion_class": motion_class, "frame_delta_range": [0.0, highest]}
        )

    assert check(IDLE_FRAME_DELTA_CAP)
    assert not check(IDLE_FRAME_DELTA_CAP + 0.001)

"""Advisory squint-legibility and value-spread numbers (T-0109).

Implements the automated proxies for two concept-sheet requirements in
`docs/design/13-asset-pipeline.md` §6.9: the squint test and deliberate value
separation. The output goes to the human at concept review (§6, gate 1 of 2).

There is no threshold on the results and no verdict. The exit code only says
whether the files could be read, so nothing can gate on the numbers by accident.

    python concept_review_metrics.py sheet.png [more.png ...] [--json]
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict, dataclass

import numpy as np
from PIL import Image

# §6.9: "downscaling the sheet to ~10% scale and checking it still reads".
SQUINT_SCALE = 0.10
MIN_SQUINT_SIDE = 16
# Smallest neighbour step (0-255) counted as an edge. This defines what is
# measured; it is not a bar the sheet has to clear. At 16, full-range pixel noise
# still leaves more edges after the downscale than bold blocks do.
EDGE_STEP = 32
HISTOGRAM_BINS = 16
# Share of the sheet a bin needs before it counts as occupied, so a few stray
# pixels do not inflate coverage.
OCCUPIED_SHARE = 0.01
# The middle third of the value range.
MID_BAND = (85, 170)


@dataclass(frozen=True)
class SheetMetrics:
    edge_density: float
    value_spread: float
    value_coverage: float
    mid_band_share: float
    value_histogram: tuple[float, ...]


def _luma(image: Image.Image) -> Image.Image:
    """Perceived value. HSV's V would call pure blue as bright as white."""
    if image.convert("RGBA").getextrema()[3][0] < 255:
        raise ValueError("sheet has transparent pixels; flatten it before measuring")
    return image.convert("RGB").convert("L")


def _edge_density(luma: Image.Image) -> float:
    size = tuple(round(side * SQUINT_SCALE) for side in luma.size)
    if min(size) < MIN_SQUINT_SIDE:
        raise ValueError(f"sheet {luma.size} is too small to downscale to {SQUINT_SCALE:.0%}")
    small = np.asarray(luma.resize(size, Image.Resampling.BOX), dtype=np.int16)
    steps = [np.abs(np.diff(small, axis=axis)).ravel() for axis in (0, 1)]
    return float((np.concatenate(steps) >= EDGE_STEP).mean())


def measure_sheet(image: Image.Image) -> SheetMetrics:
    luma = _luma(image)
    values = np.asarray(luma)
    low, high = np.percentile(values, (5, 95))
    shares = np.histogram(values, bins=HISTOGRAM_BINS, range=(0, 256))[0] / values.size
    return SheetMetrics(
        edge_density=_edge_density(luma),
        value_spread=float(high - low) / 255,
        value_coverage=float((shares >= OCCUPIED_SHARE).mean()),
        mid_band_share=float(((values >= MID_BAND[0]) & (values < MID_BAND[1])).mean()),
        value_histogram=tuple(float(share) for share in shares),
    )


def format_report(name: str, metrics: SheetMetrics) -> str:
    peak = max(metrics.value_histogram)
    bars = "".join(" .:-=+*#"[round(share / peak * 7)] for share in metrics.value_histogram)
    return "\n".join(
        (
            f"### {name}",
            "",
            "Advisory numbers for the concept reviewer (13-asset-pipeline.md §6.9).",
            "",
            f"- Edge density at {SQUINT_SCALE:.0%} scale: {metrics.edge_density:.1%} of neighbouring "
            "pixels differ clearly. Low means little survives the squint test.",
            f"- Value spread: {metrics.value_spread:.1%} of the dark-to-light range (5th to 95th "
            "percentile). Low means a narrow value band.",
            f"- Value coverage: {metrics.value_coverage:.1%} of {HISTOGRAM_BINS} value steps in use.",
            f"- Middle third of the range: {metrics.mid_band_share:.1%} of pixels.",
            f"- Histogram, dark to light: `[{bars}]`",
        )
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("sheets", nargs="+")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    results: dict[str, SheetMetrics] = {}
    unreadable = False
    for sheet in args.sheets:
        try:
            with Image.open(sheet) as image:
                results[sheet] = measure_sheet(image)
        except (OSError, ValueError) as error:
            unreadable = True
            print(f"{sheet}: not measured: {error}", file=sys.stderr)
    if args.json:
        print(json.dumps({name: asdict(metrics) for name, metrics in results.items()}, indent=2))
    else:
        print("\n\n".join(format_report(name, metrics) for name, metrics in results.items()))
    return 2 if unreadable else 0


if __name__ == "__main__":
    raise SystemExit(main())

"""The register of Blender palettes (T-0479, DL-33 / DL-34).

One entry per palette a Blender sheet may use. For each: the palette file and
its sha256, the sha256 of the accepted reference its colours were taken from,
the world it belongs to, the paths (relative to ``assets/final``) that may use
it, and the exceptions -- colours that need their own permission -- with the
entry that allows each one.

Order matters: the first entry whose world and paths fit a sheet is used, so
the hero's narrow path comes before the home palette's wide one.

``#7ff0b0`` (DL-35) is an exception of the home entry only: unindexed
(``index`` null), for the lamps, the tear and the resonance key, and (DL-36) the slot of an
occupied locker. An exception
with several uses lists them under ``uses``; one with a single use has ``use``.
The hero entry does not have it, so a hero sheet may not show it.
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(frozen=True)
class PaletteEntry:
    name: str
    file: str  # repo-relative
    file_sha256: str
    reference_sha256: str
    world: str
    allowed_paths: tuple[str, ...]  # relative to assets/final, one fnmatch per path part
    exceptions: tuple[dict, ...] = field(default_factory=tuple)
    #: Only ``allowed_paths`` may use this palette; 2D art may not carry its slot mapping.
    exclusive: bool = False
    #: Slot 0 must be declared fully transparent, and the sheet must be indexed (DL-34).
    transparent_slot0: bool = False


HERO_PALETTE_FILE = "assets/final/palette/hero_signal_tower_palette.json"
HOME_PALETTE_FILE = "assets/final/palette/home_palette.json"

REGISTER: tuple[PaletteEntry, ...] = (
    PaletteEntry(
        name="hero",
        file=HERO_PALETTE_FILE,
        file_sha256="7b5f06c1ad09b3e097c1ab322f7addf4497b77c8c41ffb84d82b421cc4968e50",
        reference_sha256="2e7ef71d82284469c28b1dd3bb2d91aa9285f216d3e08239e585fed7f18b8a60",
        world="Signal Tower",
        allowed_paths=("character/blender/player_*.png",),
        exceptions=(
            {
                "colour": "#00b004",
                "index": 15,
                "use": "goggle lens",
                "status": "decided",
                "allowed_by": "DL-34",
            },
        ),
        exclusive=True,
        transparent_slot0=True,
    ),
    PaletteEntry(
        name="home",
        file=HOME_PALETTE_FILE,
        file_sha256="8e8f4bd9fe43e8c94df607251df5960e1695a9602decbd3d4deaf8047a4aaa95",
        reference_sha256="9660a2c64d5695cb8657c76cd4e29fb0fc4c992435140047f8b0dca910036460",
        world="Signal Tower",
        allowed_paths=("*/blender/*.png",),
        exceptions=(
            {
                "colour": "#7ff0b0",
                "index": None,
                "uses": ("lamps", "tear", "resonance key", "occupied locker slot"),
                # DL-36 incorporates DL-35's three uses unchanged and adds the fourth.
                # A record citing only the original three cites DL-35; one naming
                # the locker slot cites DL-36.
                "allowed_by_use": {
                    "lamps": "DL-35",
                    "tear": "DL-35",
                    "resonance key": "DL-35",
                    "occupied locker slot": "DL-36",
                },
                "status": "decided",
                "allowed_by": "DL-35",
            },
        ),
    ),
)

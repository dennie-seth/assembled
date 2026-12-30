# Blender art: the hero

**Author:** Claude

Scripts that model, animate, render and reduce the player character's idle sheet,
`assets/final/character/blender/player_idle.png`. The rules are DL-33 and DL-34 in
`docs/decision-log.md`.

| File | What it does |
|---|---|
| `hero.py`, `body.py`, `kit.py` | Build the model, its rig and the cloth coat |
| `hero_measurements.json` | Body proportions, and which are measured, estimated or chosen |
| `animate.py`, `stage.py` | Animate the idle by hand-written curves, simulate the coat, render at 12x |
| `hero_materials.py`, `pixelize.py` | Turn each render into 64x48 palette pixels |
| `palette_from_picture.py` | Check that every palette colour comes from the approved picture |
| `build_hero_idle.py` | Run all of it |
| `make_record.py` | Write the sheet's `.provenance.json` |
| `reference/` | The approved picture and the ComfyUI workflow that made it |

## Rebuild

Needs the Blender, Python, NumPy and Pillow versions named in the sheet's record. From the repo root:

    python assets/src/blender/build_hero_idle.py --blender <path to blender> --check

It writes to `assets/out/blender/` and ends with `IDENTICAL` when the new sheet has the same pixels
as the committed one. It takes about half a minute. It was tested on Windows with an NVIDIA graphics
card; other systems and cards may render slightly differently.

After any change to a script, the sheet or the reference, write the record again:

    python assets/src/blender/make_record.py --blender <path to blender> --blender-archive <its zip>

## The sheet

12 frames in one row, 64x48 pixels each, 8 frames per second, looping. The hero faces right, turned
20 degrees towards the viewer, 40 pixels tall, with the soles 4 pixels above the bottom edge. Slot 0 is
transparent.

The other clips are not here yet: moving clips need card T-0533 first.

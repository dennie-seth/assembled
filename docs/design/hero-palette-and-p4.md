# The hero's palette, P-4 and the palette-swap shaders

**Author:** Claude (Sonnet 5.5)
**Card:** T-0483
**Status:** findings and a proposal. **Nothing here is decided.** The choice between the options in §5 belongs to a person (@DennieSeth). Approving this card accepts the findings in §1 to §4 as accurate. It does not choose an option, and it does not change a shader, a palette, P-4, DL-33 or DL-34.
**Read at:** `efbf28cb`. The two shaders, `chroma_sprite.gd` and the home palette are unchanged since `6d06c7d5`, where the card saw them. The hero's palette file did not exist at `6d06c7d5`; T-0479 added it (`fc28b5cb`).

## Answer in short

The hero's palette meets P-4's ordering requirement. Its visible slots run from dark to light. Slots 0 and 1 have equal lightness, but slot 0 is transparent. Whether the hero's palette satisfies P-4 in full remains open under DL-34. P-4 requires the same value-ramp position across assets but does not define how to establish that across separately authored palettes. P-4 does not ask for equal lightness, equal gaps or equal roles, and this document does not say it does.

Separately, neither shader reliably recovers slot numbers from indexed PNGs decoded to colours. That is a fault of the rendering path, not of any palette, and it affects home sheets as much as the hero's.

## How to read the evidence

Every statement is marked one of three ways.

- **Read.** Taken from a file in this repo, with `file:line`.
- **Calculated.** Worked out by hand from the shader source and the palette files, with the formula shown. The Oklab lightness figures came from a throwaway Node script implementing Ottosson's published Oklab matrices on sRGB hex values. It is not committed, because the diff for this card is this document only.
- **Observed.** Seen in a running Godot. **Nothing in this document is observed by this card.** The run had no Godot grant. The one engine fact the argument leans on, that Godot decodes an indexed PNG into colours, is recorded as verified on Godot 4.7.1 in `docs/design/13-asset-pipeline.md:196`; this card read that sentence and did not repeat the check. Every "calculated" cell is a prediction that someone with a Godot build should confirm (§6, item 7).

---

## 1. The three points on develop

### Point 1: "an indexed PNG that Godot loads as colours carries the colour in red, not the slot" — **confirmed**

- `client/shaders/chroma_palette_swap.gdshader:11-12` and `:67-69` (read): the shader treats `texture(TEXTURE, UV).r` as the palette index, 0.0 as index 0 and 1.0 as index 255.
- `client/shaders/chroma.gdshader:8-9` and `:50-52` (read): the same assumption, "each pixel's red channel carries a palette index (0–15)".
- `docs/design/13-asset-pipeline.md:196` (read): with a tRNS chunk an indexed PNG loads as `FORMAT_RGBA8`, without one as `FORMAT_RGB8`. Either way the loader has already turned the index into the palette's colour and the slot number is gone.
- So the red channel the shaders read is the red component of the slot's colour, not the slot. For the hero that is `0x3b` for slot 5 and `0x00` for slot 15 (§2).
- The same holds for home sheets: home slot 5 (`#224d32`) reads `0x22`, home slot 15 (`#a8a4a0`) reads `0xa8`. The rendering path does not reliably recover slot numbers for any sheet, whichever palette it uses.
- Neither shader's header nor `13-asset-pipeline.md` §3.0 says a conversion step exists. §3.0's "the palette is a separate 1D LUT texture" describes storage. No file in the repo converts the indexed PNG into a texture that holds slot numbers.

### Point 2: "`chroma.gdshader` expects slot / 15 and a 16-wide strip; the other expects slot / 255 and a 256-wide strip" — **confirmed**

| | `chroma.gdshader` | `chroma_palette_swap.gdshader` |
|---|---|---|
| Slot encoding in `TEXTURE.r` | `slot / 15` ("normalised … index / 15", `:52`) | `slot / 255` (`:11-12`, `:69`) |
| Strip width | 16 (`:43`, `:46`: "1×16 RGBA") | 256 (`:26-27`: "1×256 (or 256×1)", "Column N / 255.0") |
| Strip uniforms | `lut`, `palette_home` (`:44`, `:47`) | `home_lut` (`:28`, default black), `foreign_lut` (`:32`, default white) |
| LUT sampler hints | `filter_nearest, repeat_disable` | `filter_nearest` plus `hint_default_black` (home) / `hint_default_white` (foreign) |
| Alpha | `COLOR.a = indexed.a` (`:78`); LUT alpha ignored | `out_col.a * bleed_alpha` (`:115`); LUT alpha multiplied in, source alpha drives the bleed ramp (`:73`, `:111`) |
| Mix toward foreign | `t = 0.15 + 0.85 * p` (`:73`): never zero | `pow(p, 2)` (`:59`, `:89`): zero at p = 0 |
| Bleed ramp (T-0122) | none | yes (`:45-64`, `:94-111`) |

Two things the card did not list:

- The mix curves disagree. `chroma.gdshader`'s header says "at collapse_proximity = 0.0 the foreign LUT is applied at full saturation" (`:28`), while the code at `:70-73` applies it at 0.15. `ChromaSprite` mirrors the `pow(p, 2)` curve (`client/chroma_sprite.gd:19`, `:75-76`), so `chroma_palette_swap.gdshader` is the shader the client script is built for.
- A texture written for one shader does not work in the other (calculated, §2).

### Point 3: "`chroma_sprite.gd` never sets `home_lut` or `foreign_lut`, and no scene uses it" — **confirmed, with two additions**

- `client/chroma_sprite.gd:63-65` (read) forwards only `origin_palette`, `collapse_proximity` and `bleed_proximity`. A search of the repo for `home_lut` and `foreign_lut` finds them only in `chroma_palette_swap.gdshader`.
- **With no strips set** (per Godot's documentation, not observed): an unset `hint_default_black` sampler reads opaque black and an unset `hint_default_white` one opaque white. Calculated for a `ChromaSprite` with opaque defaults: a home object (`origin_palette` 0) is black. A foreign object is `mix(black, white, p²)` (`chroma_palette_swap.gdshader:89-91`), so black at proximity 0, 0.25 grey at 0.5, white at 1. The bleed ramp (`:94-111`) also fades the inside of every sprite.
- No `.tscn` or `.tres` under `client/` references `ChromaSprite`, `chroma_sprite.gd` or either shader. The only mentions outside the shader and script are tests (`client/tests/test_chroma_shader.gd`, `test_T0122_bleed_alpha_ramp.gd`) and doc-comments in `client/scripts/collapse_clock_driver.gd:8,24` and `bleed_clock_driver.gd:16`. Nothing connects a driver.
- Addition 1: no script or scene loads `chroma.gdshader`. `client/tests/test_signal_tower.gd:251-260` reads it as text and checks it contains `origin_palette`, `collapse_proximity` and `lut`.
- Addition 2: `tools/palette-extract/src/palette_extract/lut.py` writes the strip as an N×1 mode-`P` PNG, 16 wide for the home palette (`assets/final/palette/home_palette.png`). That matches `chroma.gdshader`, not `chroma_palette_swap.gdshader`. A `P` PNG is itself loaded as colours, so it is a usable colour strip but not a slot texture. No foreign palette file exists anywhere in the repo.

---

## 2. What each shader reads for hero slots 5 and 15

### Assumptions (used by every row)

- **Strip width:** 256 for `chroma_palette_swap.gdshader`, 16 for `chroma.gdshader`, as each file declares.
- **Strip filtering:** nearest, as both declare. The texel for a lookup at `u` is `floor(u × width)`. **Clamping to `width − 1` is assumed.** `chroma.gdshader` asks for it with `repeat_disable`; `chroma_palette_swap.gdshader` sets no repeat hint, so its default applies. Where it matters (`u = 1.0`) the table says so: with repeat on, `u = 1.0` would wrap to texel 0.
- **Sprite-texture filtering:** neither shader sets a filter for `TEXTURE`, and `client/project.godot` sets no `default_texture_filter`, so Godot's default (linear) applies to a plain `Sprite2D` (documentation, not observed). Linear filtering blends neighbouring texels, and on a slot-number texture it invents slot numbers (for example between 3 and 9). Slot-number rows assume nearest filtering is set.
- **Alpha:** the sprite carries tRNS, so slot 0 has alpha 0 and the rest alpha 1 (`13-asset-pipeline.md` §3.7); both shaders read `TEXTURE.a`. The LUT is assumed fully opaque.
- **Normalisation:** an 8-bit value `v` reads as `v / 255`.
- **Hero slots:** `assets/final/palette/hero_signal_tower_palette.json`: slot 5 = `#3b3425` (coat-dark), slot 15 = `#00b004` (goggle lens).

### The table (all calculated)

"Colour case" is the sprite as Godot loads an indexed PNG today. "Slot case" is a texture that really holds slot numbers, written the way that shader expects.

| Shader | Texture case | Hero slot | `TEXTURE.r` | Lookup `u` | Texel read | What that is |
|---|---|---|---|---|---|---|
| `chroma_palette_swap` (256) | colour | 5 | `0x3b` = 59 | 59/255 = 0.2314 | `floor(0.2314 × 256)` = **59** | column 59 of a 256-wide strip; a 16-colour strip has nothing there, so it depends on padding |
| | colour | 15 | `0x00` = 0 | 0 | **0** | slot 0, the background key, not the lens |
| | slot (`n/255`) | 5 | 5 | 0.0196 | **5** | correct |
| | slot (`n/255`) | 15 | 15 | 0.0588 | **15** | correct |
| `chroma` (16) | colour | 5 | 59 | 0.2314 | `floor(3.70)` = **3** | slot 3, wrong (hero slot 3 is dark-parts) |
| | colour | 15 | 0 | 0 | **0** | slot 0, not the lens |
| | slot (`n/15`) | 5 | 85 | 0.3333 | `floor(5.33)` = **5** | correct |
| | slot (`n/15`) | 15 | 255 | 1.0 | `floor(16)` = 16, clamped to **15** | correct only if clamping is on (repeat would give 0) |
| `chroma` (16) | slot written for the other shader (`n/255`) | 5 | 5 | 0.0196 | **0** | wrong |
| | | 15 | 15 | 0.0588 | **0** | wrong |
| `chroma_palette_swap` (256) | slot written for `chroma` (`n/15`) | 5 | 85 | 0.3333 | **85** | wrong |
| | | 15 | 255 | 1.0 | `floor(256)` = 256, clamped to **255** (wraps to 0 with repeat) | wrong |

Reading the table:

- In the colour case the lens (slot 15, red `0x00`) is looked up as slot 0 in both shaders, so a swap cannot find the lens colour.
- The colour case reads different slots from different strips (59 against 3 for slot 5).
- The slot case works in either shader only if the texture is written for that shader. The encodings differ by a factor of 17.

For completeness, home slots 5 and 15 in the colour case read `0x22` = 34 and `0xa8` = 168: texels 34 and 168 in the 256 strip, texels 2 and 10 in the 16 strip (calculated).

### Slots 0 and 1 (edge case)

Hero slots 0 and 1 are both `#040907` (palette file; DL-34: index 0 transparent, 16 slots including it). That is 15 distinct colours in 16 slots. They have the same RGB but different alpha: slot 0 is transparent (tRNS), slot 1 opaque.

- **What each shader samples today (calculated, colour case).** Both decode to red `0x04` = 4. `chroma_palette_swap.gdshader` reads texel `floor(4/255 × 256)` = **4** of its 256-wide strip; `chroma.gdshader` reads texel `floor(4/255 × 16)` = **0** of its 16-wide strip. Neither shader distinguishes the two source slots in its palette lookup. Their alpha values still differ.
- **Telling them apart.** RGB alone is ambiguous, but the loaded RGBA texture is not, because alpha differs. Close colours in general can also be told apart when the texture is lossless and not filtered. A step that converts colour back to a slot must use alpha as well, and must not take the first RGB match, which would turn every "lines" pixel into background.
- **Slot-number texture.** 0 and 1 are distinct values, so a foreign strip may give them different colours. Slot 0's colour is never seen, since alpha is 0. A slot-number texture can derive transparency from "slot is not 0", with opaque tiles (which have no transparent slot) treated apart.
- **Ramp.** The hero's two entries tie on lightness (both L = 0.132) but one is transparent. Home slots 0 and 1 are 0.178 and 0.213, a gap of 0.036.
- **Edge pixels.** Both decode to the same colour, so a linear-filtered edge between them shows no fringe, and the shaders sample the same strip position across it.

---

## 3. The two palettes, slot by slot, by Oklab lightness

All figures **calculated**. Lightness is Oklab L (0 black, 1 white). "Rank" is the position when the 16 colours are sorted by L (ties broken by slot number).

| Slot | Home hex | Home L | Home rank | Hero hex | Hero role | Hero L | Hero rank | Hero − home |
|---|---|---|---|---|---|---|---|---|
| 0 | `#12110e` | 0.178 | 0 | `#040907` | transparent | 0.132 | 0 | −0.046 |
| 1 | `#1a1916` | 0.213 | 1 | `#040907` | lines | 0.132 | 1 | −0.082 |
| 2 | `#0b2d18` | 0.266 | 2 | `#382115` | boots-dark | 0.274 | 2 | +0.008 |
| 3 | `#123c23` | 0.319 | 3 | `#2d281c` | dark-parts | 0.278 | 3 | −0.041 |
| 4 | `#3d3b31` | 0.351 | 4 | `#2c2b24` | trousers-dark | 0.288 | 4 | −0.063 |
| 5 | `#224d32` | 0.381 | 5 | `#3b3425` | coat-dark | 0.328 | 5 | −0.053 |
| 6 | `#49493b` | 0.401 | 6 | `#473321` | gloves | 0.339 | 6 | −0.062 |
| 7 | `#4c553a` | 0.434 | 7 | `#523222` | boots-light | 0.352 | 7 | −0.082 |
| 8 | `#58554c` | 0.449 | 8 | `#3e403a` | helmet-dark | 0.368 | 8 | −0.082 |
| 9 | `#5a6042` | 0.475 | 9 | `#5b503a` | coat-mid | 0.436 | 9 | −0.039 |
| 10 | `#646258` | 0.495 | 10 | `#5d5748` | trousers-light | 0.458 | 10 | −0.037 |
| 11 | `#616747` | 0.500 | 11 | `#6d6e69` | helmet-mid | 0.536 | 11 | +0.036 |
| 12 | `#716f66` | 0.541 | 12 | `#8e7958` | coat-light | 0.587 | 12 | +0.047 |
| 13 | `#7e7c74` | 0.586 | 13 | `#828580` | helmet-light | 0.613 | 13 | +0.027 |
| 14 | `#8f8b86` | 0.639 | 14 | `#978260` | coat-lightest | 0.617 | 14 | −0.021 |
| 15 | `#a8a4a0` | 0.721 | 15 | `#00b004` | goggle-lens | 0.656 | 15 | −0.065 |

- Both palettes are non-decreasing in L from slot 0 to slot 15, so rank equals slot number in both. That meets P-4's ordering requirement; the hero's tie at slots 0 and 1 is against a transparent slot.
- Mean absolute difference is 0.049. The largest, worked out before rounding, is 0.082 at slot 8; slots 1 and 7 only round to the same figure. The hero ramp runs 0.132 to 0.656, the home ramp 0.178 to 0.721.

### Why both running dark to light does not make their slots mean the same

P-4 does not ask for equal lightness, equal gaps or equal roles. These are the reasons equal rank leaves DL-34's question open.

1. **A rank is an order, and the swap uses values.** The swap mixes in RGB (`mix(home_col, foreign_col, chroma)`, `chroma_palette_swap.gdshader:91`). For this example, assume a foreign strip designed against the home palette's lightness at each slot. At full foreign weight, the difference between the foreign colour and the original hero colour is `foreign_L(k) − hero_L(k)`. Compared with the corresponding home-to-foreign difference, this differs by up to 0.082 (the home ramp's average step is 0.036). This compares endpoints. At intermediate proximity the shader mixes RGB, and the resulting Oklab lightness must be calculated from that mixture. No foreign strip exists, so this is an example under that assumption.
2. **The gaps differ, and gaps keep parts apart.** Step from slot 1 to 2: hero 0.142, home 0.052. Slots 2 to 3: hero 0.004, home 0.053. Slots 13 to 14: hero 0.005, home 0.053. Slots 10 to 11: hero 0.078, home 0.005. Hero slots 2 and 3, and 13 and 14, are near-equal in lightness, so two different parts read as nearly the same value. As an example under an assumption (no foreign strip exists): a strip tuned to the home gap of about 0.05 there would pull those parts apart, and where the hero has a wide gap and the strip a narrow one (slots 10, 11) it would merge distinct parts.
3. **A slot carries a role and a hue as well as a lightness.** In the home palette slots 2, 3, 5, 7, 9 and 11 are the institutional greens (`home_palette.json`). Hero slot 5 is a coat colour. A strip authored as "home slot 5, shifted to another hue" would be applied to a coat.
4. **The top slot is not the same kind of slot.** Hero slot 15 is the lens green, a hue accent that sits last only because 0.656 is the highest lightness. Home slot 15 is the lightest grey. As an example under an assumption: a strip authored so slot 15 is the brightest highlight would turn the lens into a highlight.
5. **A shared home strip loses the hero's colours.** Assuming correctly encoded slot numbers and a strip of the right width, `chroma_palette_swap.gdshader:79-81` draws an object at origin 0 through `home_lut`. If that is the home palette, hero slot 5 becomes home green instead of coat brown. Preserving the hero's colours at origin 0 requires a different base mapping.

---

## 4. A hero sheet beside a home sheet, both swapped at once (edge case)

- **One shared strip pair.** Assume correctly encoded slot numbers and strips of the right width. In `chroma_palette_swap.gdshader`, the hero is then drawn in home colours at origin 0 and at foreign origin with proximity 0, in a mixture of home and foreign colours in between, and in foreign colours at proximity 1. In `chroma.gdshader`, a foreign origin starts at 0.15 foreign weight. With the shared home strip, coat slots 5 and 9 become greens and slots 12 and 14 become greys, losing the tan coat chosen in DL-34.
- **One material per sprite.** `ChromaSprite` makes a `ShaderMaterial` per instance (`chroma_sprite.gd:57-61`), so each sprite can in principle hold its own strips. That needs something to set them (Point 3) and a way to mark the hero sheet as the hero's; nothing does either. A new material is made only when the sprite has none of the right kind; sprites that share one material cannot hold different values without something extra. Both sprites can receive the same clock inputs. Their colour responses can still differ because origin 0 ignores collapse proximity. The bleed ramp applies to both in `chroma_palette_swap.gdshader`.
- **Atlas.** `13-asset-pipeline.md` §3.6 puts all characters in one global character atlas, a build artifact. One indexed atlas has one palette, so a hero with their own palette means either the hero is kept out of that atlas (an atlas of their own) or the atlas carries two palettes, which the indexed-preservation check does not allow. Sharing a texture does not force sprites to share a material: sprites cut from one atlas can carry different materials, which is what separate strips would need.
- **The lens green.** No foreign strip exists, so everything here is an example under stated assumptions. The shader mixes home and foreign colours (`:91`), not hero and foreign ones. If the lens followed a foreign strip it would change; if it stayed `#00b004` in every strip it would be a saturated green beside a home sheet at low proximity. The lens is not the only strong green on screen: DL-35 allows `#7ff0b0` for the Signal Tower's lamps, tear and resonance key. DL-34 records that the lens green weakens the home/foreign colour signal (chroma 176 against about 45) and proposes that no foreign palette use it (proposed, not decided).

---

## 5. Options

None is chosen here. The three below are the card's minimum; a fourth is noted at the end.

### Option A: separate strips for the hero

The hero has their own home strip and one foreign strip per `origin_palette` value, built to the hero's slots. The shader stays; the sprite picks which strips to bind. This is the arrangement DL-34 proposes.

- **What P-4 would have to say.** "Index `N` means palette slot `N` of the palette family the asset declares, at the same ramp position; an asset is swapped through strips of its own family." It must name the families (home, hero) and say how a sheet declares one. P-4 today (`13-asset-pipeline.md:72`) speaks of one slot set for every asset.
- **Files that change.** `docs/design/13-asset-pipeline.md` (§3.0, §2 index-semantics row); `docs/decision-log.md` (a new entry settling DL-34's open point); `tools/asset-gate/src/asset_gate/palette.py` and `palette_register.py` (a per-family slot set, which `HERO_PALETTE_FILE` already starts); new strip files under `assets/final/palette/`; `client/chroma_sprite.gd` (choose strips by family); plus §6.
- **Reaction to the collapse.** A does not by itself make the hero react: with `origin_palette` 0 both shaders ignore collapse proximity, and the bleed ramp of `chroma_palette_swap.gdshader` still applies. A also needs a decision on the hero's origin, or another shader rule.
- **The lens green.** In the hero's home strip slot 15 is `#00b004`. DL-34 proposes the same green in all the hero's strips, so it never changes. If instead it follows the foreign strip, that proposal is dropped. Whether a foreign palette may use the lens green is a separate rule needed whichever option is chosen.
- **Cost.** New authored colours for every foreign palette, once per family. Slots 0 and 1 of those strips need their own rule (§2).

### Option B: reorder the hero's slots

Renumber the hero's colours so hero slot `k` means what home slot `k` means.

- **What it can do (calculated).** The hero palette already runs in lightness order, so slot `k` already has rank `k`. Sorting both lists gives the smallest total lightness difference between them, so no other order beats it on total lightness (this says nothing about each gap individually). Reordering by lightness changes nothing. Reordering by role or hue (coat colours in home's green slots) breaks the dark-to-light order that DL-34 and P-4 state.
- **What P-4 would have to say.** That a slot's meaning includes role and hue, with an explicit mapping of roles that the home palette does not have today.
- **Files that change.** The hero palette file (marked "do not reorder or renumber"), every hero sheet already generated, the hero's generator, DL-34's table and the gate.
- **The lens green.** It stays at slot 15 if the ramp rule survives, placing it at the home highlight's slot. If the ramp rule is dropped it can go anywhere.
- **Alone it does not work.** B alone cannot preserve the hero's colours through the home strip (§3, point 5). It is useful only with A.

### Option C: leave the hero out of the swap

Hero sheets are drawn as decoded, with no palette-swap material.

- **What P-4 would have to say.** A scope line: "P-4 binds every asset drawn through the palette swap. Assets declared swap-exempt (the hero's sheets, DL-34) are held to their own palette instead." The exemption would be listed, not open-ended.
- **What stays.** Leaving the hero out of the swap must not switch off a check. The palette sweep already compares each slot with the hero's own palette. That check, transparency, the lens exception and all other gates stay. Only the shared swap contract would not apply.
- **Files that change.** `docs/design/13-asset-pipeline.md` (§3.0 scope sentence); `docs/decision-log.md` (a new entry); the asset-gate's index-semantics check only where it would require the hero to share the home slot meaning. No shader, no `chroma_sprite.gd`, no strip file, no hero sheet or palette.
- **The lens green.** It never changes, since the hero is not swapped. C does not settle whether a foreign palette may use the lens green; that needs its own rule, whichever option is chosen.
- **What it costs.** The hero does not reflect the collapse clock. That may be the intent or not; `01-vision.md:211` says things that "bled in" render in their own palette, and does not say whether the hero belongs to the home universe. If the hero is taken to be at home, that is an assumption, not something the vision states. It is a design call.

### A fourth, not costed here

One 32-slot strip holding both families, with a per-sprite slot offset, keeps one shader and one material but needs an offset the shader does not have. It gives the cleanest P-4 text (one global slot set) and is the biggest change.

### Proposal

**C, for now.** This is a proposal. **Approving this card accepts the findings in §1 to §4. It does not choose an option, and the choice is still a person's.**

Why C: it keeps the hero's look with the least work for the hero, and it can be changed later. The existing hero sheets and palette can be retained if A is chosen later. Moving to A would require the strips, family rules, runtime binding and corresponding validation described above. If the hero should react to collapse, consider A together with an explicit rule for that response.

---

## 6. What must be built

Nothing below is changed by this card.

This is the proposed path to a swap in the game. A bare demonstration can set the uniforms by hand, without clock drivers or an atlas build.

### Before any swap can be shown working, whichever option is chosen

1. **One shader and one strip contract.** Two shaders with different slot encodings (`n/15` against `n/255`), widths (16 against 256), alpha and mix curves follow different contracts; each can work with inputs made for it, but the game needs one (§1, point 2). `client/tests/test_signal_tower.gd:251-260` pins `chroma.gdshader`'s text and would change with it.
2. **A texture that really holds slot numbers,** with nearest filtering and lossless import (no mipmaps, no lossy format, no colour conversion on the stored value; whether Godot converts on this path is not verified here). Godot decodes an indexed PNG to colours (Point 1), so a build step must write it from the same indexed source the gate checks, as a single-channel value `n` or `17 × n` to match the shader, and the atlas step (§3.6) must emit it deterministically. Exact RGBA recovery is possible for distinct decoded values under lossless, unfiltered sampling. Filtering, colour conversion or loss of alpha can make recovery ambiguous.
3. **Alpha.** Decide where silhouette alpha comes from once the slot texture replaces the colour PNG (tRNS lives in the indexed file): an alpha channel, a second texture, or "slot is not 0" with opaque tiles treated apart.
4. **At least one foreign strip,** in the chosen width. The repo has only the home strip (16 × 1). Padding for a 256-wide strip holding 16 colours must be defined.
5. **A scene that sets them.** `ChromaSprite` must bind the strips per sprite and a scene must use it with the clock drivers connected (Point 3).

### Recommended before shipping

6. **A shared `origin_palette` to strip mapping in `shared/`.** `origin_palette` is a `SMALLINT` on the server (`server/migrations/007_items.sql:27`); client and server share its ids, so the mapping belongs in `shared/`.
7. **An engine-side pixel test.** Current tests check that the shader loads, that `ChromaSprite` extends `Sprite2D`, and a GDScript copy of the maths. None renders a sprite and compares colours. The "calculated" cells of §2 should be confirmed on a Godot build.
8. **A gate check that the slot texture and the indexed PNG agree,** so a regenerated sheet cannot drift from its slot texture.
9. **Retire the second shader,** once the first is wired and tested.
10. **Decide what the hero does** (§5) before the hero's sheets are bound to anything.

---

## 7. Not in this document

- No shader, palette, P-4 text, DL-33 or DL-34 entry was changed.
- The foreign palettes themselves: their colours, count and relation to DL-1.
- Whether the hero should react to the collapse clock at all. §5 sets out what each option costs; the answer is a person's.
- A link from `docs/DESIGN.md`, because the diff for this card is this one file.

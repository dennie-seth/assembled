# The hero's palette, P-4 and the palette-swap shaders

**Author:** Claude (Sonnet 5.5)
**Card:** T-0483
**Status:** findings and a proposal. **Nothing here is decided.** The choice between the options in §5 belongs to a person (@DennieSeth). Approving this card accepts the findings in §1 to §4 as accurate. It does not choose an option, and it does not change a shader, a palette, P-4, DL-33 or DL-34.
**Read at:** `efbf28cb`. The three client files and both palettes are unchanged since `6d06c7d5`, where the card saw them.

## How to read the evidence

Every statement is marked one of three ways.

- **Read.** Taken from a file in this repo, with `file:line`.
- **Calculated.** Worked out by hand from the shader source and the palette files, with the formula shown. The Oklab lightness figures came from a throwaway Node script that implements Ottosson's published Oklab matrices on sRGB hex values. It is not committed, because the diff for this card is this document only.
- **Observed.** Seen happening in a running Godot. **Nothing in this document is observed by this card.** The run had no Godot grant. The one engine fact the argument leans on, that Godot decodes an indexed PNG into colours, is recorded as already verified on Godot 4.7.1 in `docs/design/13-asset-pipeline.md:196`. This card read that sentence and did not repeat the check. Anything in a table marked "calculated" is a prediction that someone with a Godot build should confirm (§6, item 8).

---

## 1. The three points on develop

### Point 1: "an indexed PNG that Godot loads as colours carries the colour in red, not the slot" — **confirmed**

- `client/shaders/chroma_palette_swap.gdshader:11-12` and `:67-69` (read): the shader treats `texture(TEXTURE, UV).r` as the palette index, with 0.0 as index 0 and 1.0 as index 255.
- `client/shaders/chroma.gdshader:8-9` and `:50-52` (read): the same assumption, "each pixel's red channel carries a palette index (0–15)".
- `docs/design/13-asset-pipeline.md:196` (read): with a tRNS chunk, an indexed PNG loads as `FORMAT_RGBA8`; without one, as `FORMAT_RGB8`. Either way the loader has already turned the index into the palette's colour, and the slot number is gone.
- So the red channel the shaders read is the red component of the slot's colour. It is not the slot. For a hero sheet that is `0x3b` for slot 5 and `0x00` for slot 15 (§2).
- The same applies to home sheets, not only the hero's. Home slot 5 (`#224d32`) reads as `0x22`, home slot 15 (`#a8a4a0`) as `0xa8`. P-4 is therefore not currently reachable by either shader for any sheet, whichever palette it uses.
- Neither shader's header nor `13-asset-pipeline.md` §3.0 says a conversion step exists. §3.0's "the palette is a separate 1D LUT texture" describes storage. No file in the repo converts the indexed PNG into a texture that actually holds slot numbers.

### Point 2: "`chroma.gdshader` expects slot / 15 and a 16-wide strip; the other expects slot / 255 and a 256-wide strip" — **confirmed**

| | `chroma.gdshader` | `chroma_palette_swap.gdshader` |
|---|---|---|
| Slot encoding in `TEXTURE.r` | `slot / 15` ("normalised … index / 15", `:52`) | `slot / 255` (`:11-12`, `:69`) |
| Strip width | 16 (`:43`, `:46`: "1×16 RGBA") | 256 (`:26-27`: "1×256 (or 256×1)", "Column N / 255.0") |
| Strip uniforms | `lut`, `palette_home` (`:44`, `:47`) | `foreign_lut`, `home_lut` (`:28`, `:32`) |
| LUT sampler hints | `filter_nearest, repeat_disable` | `filter_nearest` plus `hint_default_black` / `hint_default_white` |
| Alpha | `COLOR.a = indexed.a` (`:78`); LUT alpha is ignored | `out_col.a * bleed_alpha` (`:115`); LUT alpha is multiplied in, source alpha drives the bleed ramp (`:73`, `:111`) |
| Mix toward foreign | `t = 0.15 + 0.85 * p` (`:73`): never zero | `pow(p, 2)` (`:59`, `:89`): zero at p = 0 |
| Bleed ramp (T-0122) | none | yes (`:45-64`, `:94-111`) |

Two things the card did not list:

- The mix curves disagree. `chroma.gdshader`'s own header says "at collapse_proximity = 0.0 the foreign LUT is applied at full saturation" (`:28`), while the code at `:70-73` applies it at 0.15. The header and the code of one file contradict each other. `ChromaSprite` mirrors the `pow(p, 2)` curve (`client/chroma_sprite.gd:19`, `:75-76`), so `chroma_palette_swap.gdshader` is the one the client script is built for.
- A texture written for one shader does not work in the other. Calculated in §2: a `slot / 255` texture read by `chroma.gdshader` lands on texel 0 for every slot 0 to 15.

### Point 3: "`chroma_sprite.gd` never sets `home_lut` or `foreign_lut`, and no scene uses it" — **confirmed, with two additions**

- `client/chroma_sprite.gd:63-65` (read) forwards only `origin_palette`, `collapse_proximity` and `bleed_proximity`. A search of the repo for `home_lut` and `foreign_lut` finds them only in `chroma_palette_swap.gdshader`.
- Per Godot's documentation (not observed here), an unset `hint_default_black` sampler reads as opaque black. A `ChromaSprite` today would therefore draw a black silhouette with the correct alpha, in every state.
- No `.tscn` or `.tres` under `client/` references `ChromaSprite`, `chroma_sprite.gd` or either shader. The only mentions outside the shader and the script are in tests (`client/tests/test_chroma_shader.gd`, `client/tests/test_T0122_bleed_alpha_ramp.gd`) and in the doc-comments of `client/scripts/collapse_clock_driver.gd:8,24` and `client/scripts/bleed_clock_driver.gd:16`, which show how a caller would connect a signal. Nothing connects one.
- Addition 1: `chroma.gdshader` is not loaded by any script or scene. `client/tests/test_signal_tower.gd:251-260` reads it as a text file and checks that it contains the words `origin_palette`, `collapse_proximity` and `lut`. It exists as a spec string rather than a working shader.
- Addition 2: `tools/palette-extract/src/palette_extract/lut.py` (read) writes the strip as an N×1 mode-`P` PNG, which is 16 wide for the home palette (`assets/final/palette/home_palette.png`, 16 × 1, 8-bit colormap). That width matches `chroma.gdshader` and not `chroma_palette_swap.gdshader`. A 16 × 1 `P` PNG is itself loaded as colours, so it is a usable colour strip but not a slot texture. No foreign palette file exists anywhere in the repo.

---

## 2. What each shader reads for hero slots 5 and 15

### Assumptions (stated once, used by every row)

- **Strip width:** 256 for `chroma_palette_swap.gdshader`, 16 for `chroma.gdshader`, as each file declares.
- **Strip filtering:** nearest, as both files declare. A strip texel for a lookup at `u` is `floor(u × width)`, clamped to `width − 1`. The clamp is what `repeat_disable` gives `chroma.gdshader`. `chroma_palette_swap.gdshader` sets no repeat hint, so its default applies; only slot 255 (`u = 1.0`) could reach the edge, which hero slots 5 and 15 do not.
- **Sprite-texture filtering:** the shaders do not set a filter for `TEXTURE`. `client/project.godot` sets no `default_texture_filter`, so Godot's default (linear) applies to a plain `Sprite2D`. This is the default from Godot's documentation, not observed. Linear filtering blends neighbouring texels: on a colour texture that is a harmless blend at silhouette edges, on a slot-number texture it invents slot numbers that do not exist (for example between slot 3 and slot 9). Every "slot-number texture" row below needs nearest filtering on the sprite, set in the import or on the node.
- **Alpha:** the sprite carries tRNS, so slot 0 has alpha 0 and all others alpha 1 (`13-asset-pipeline.md` §3.7). Alpha is read from `TEXTURE.a` in both shaders. The LUT is assumed fully opaque.
- **Normalisation:** an 8-bit channel value `v` reads in the shader as `v / 255`.
- **Hero slots:** from `assets/final/palette/hero_signal_tower_palette.json`: slot 5 = `#3b3425` (coat-dark), slot 15 = `#00b004` (goggle lens).

### The table (all entries calculated)

"Colour case" is the sprite as Godot loads an indexed PNG today (Point 1). "Slot case" is a texture that really holds slot numbers, written the way the shader in that row expects.

| Shader | Texture case | Hero slot | `TEXTURE.r` | Lookup `u` | Texel read | What that is |
|---|---|---|---|---|---|---|
| `chroma_palette_swap` (256) | colour | 5 | `0x3b` = 59 | 59/255 = 0.2314 | `floor(0.2314 × 256)` = **59** | column 59 of a 256-wide strip. A 16-colour palette strip has nothing there; what it reads depends on how the strip was padded |
| | colour | 15 | `0x00` = 0 | 0 | **0** | slot 0, the background key, not the lens |
| | slot (`r = n/255`) | 5 | 5 | 0.0196 | **5** | correct |
| | slot (`r = n/255`) | 15 | 15 | 0.0588 | **15** | correct |
| `chroma` (16) | colour | 5 | 59 | 0.2314 | `floor(0.2314 × 16)` = **3** | slot 3, wrong slot (hero slot 3 is dark-parts) |
| | colour | 15 | 0 | 0 | **0** | slot 0, not the lens |
| | slot (`r = n/15`) | 5 | 85 | 0.3333 | `floor(5.33)` = **5** | correct |
| | slot (`r = n/15`) | 15 | 255 | 1.0 | `floor(16)` = 16, clamped to **15** | correct, but only because of the clamp |
| `chroma` (16) | slot written for the other shader (`r = n/255`) | 5 | 5 | 0.0196 | **0** | wrong |
| | slot written for the other shader | 15 | 15 | 0.0588 | **0** | wrong |
| `chroma_palette_swap` (256) | slot written for `chroma` (`r = n/15`) | 5 | 85 | 0.3333 | **85** | wrong |
| | slot written for `chroma` | 15 | 255 | 1.0 | **255** (clamped) | wrong |

Reading the table:

- In the colour case the hero's lens (slot 15, `#00b004`) reads red `0x00`, so it is looked up as slot 0 in both shaders. The lens would take whatever colour the strip holds at index 0. A swap cannot find the lens colour.
- The colour case also reads different slots from different strips (59 against 3 for slot 5), so even a hand-built strip that "works" for one shader would not for the other.
- The slot case works in both shaders only if the texture is written for that shader. The two encodings differ by a factor of 17 (`17 × n` against `n`), and the 8-bit encoding of `n/15` is exact only because `255/15 = 17`.
- For a texture that really holds slot numbers, the two shaders agree on slots 5 and 15 if the encoding and strip width match. Everything else in §3 to §5 is about what the slot means once found.

The same lookups for home slots 5 and 15, for completeness (calculated): colour case reads `0x22` = 34 and `0xa8` = 168, so texel 34 and 168 in the 256 strip, and texel 2 and 10 in the 16 strip.

### Slots 0 and 1 (edge case)

Hero slots 0 and 1 are both `#040907` (palette file, slots 0 and 1; DL-34: "index 0 fully transparent … the palette fits in 16 slots, including the transparent one"). That is 15 distinct colours in 16 slots.

- **Colour case.** Both decode to red `0x04`. The shader cannot tell them apart. Alpha still separates them (slot 0 has alpha 0 from tRNS), so the silhouette is right, and a swap gives slot 0 and slot 1 pixels the same colour, which is correct because they are the same colour. What breaks is any step that converts colour back to a slot: it cannot choose between 0 and 1, and the natural choice (the first match) turns every "lines" pixel into transparent background.
- **Slot case.** They are distinct values (0 and 1), so a foreign strip may give them different colours. If a foreign strip gives slot 1 a colour other than slot 0's, the hero's outlines change colour under the swap while the background stays invisible, which is legitimate. If a foreign strip is authored with slot 0 equal to slot 1 by copying the hero's own pattern, the outline follows it. Either way slot 0's colour is never seen, because alpha is 0.
- **Ramp consequence.** P-4's "same value-ramp position" is satisfied by rank (below), but at slots 0 and 1 the hero's two entries tie on lightness (both L = 0.132), so the ramp is non-strict there. Home slots 0 and 1 are 0.178 and 0.213, a gap of 0.035.
- **Edge pixels.** Both decode to the same colour, so a linear-filtered silhouette edge blends the outline colour with itself and shows no fringe. That is an accident of the palette. It disappears the moment slot 0 and slot 1 get different colours in any strip.

---

## 3. The two palettes, slot by slot, by Oklab lightness

All figures **calculated**. Lightness is Oklab L (0 black, 1 white). "Rank" is the slot's position when the 16 colours are sorted by L (ties broken by slot number).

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

- Both palettes are non-decreasing in L from slot 0 to slot 15, so both have rank equal to slot number at every slot. The text of P-4 as written ("the same value-ramp position") is therefore met by rank alone.
- Mean absolute difference is 0.049 and the largest is 0.082 (slots 1, 7 and 8). The hero ramp runs 0.132 to 0.656 against the home ramp's 0.178 to 0.721.

### Why both running dark to light does not make their slots mean the same

1. **A rank is an order, and the swap uses values.** The swap replaces slot `k` of the sprite with slot `k` of another strip, and mixes in RGB (`mix(home_col, foreign_col, chroma)`, `chroma_palette_swap.gdshader:91`). What a foreign strip's slot `k` was designed against is home slot `k`'s lightness, not rank `k` of some other palette. Where the hero's slot `k` is darker or lighter than home's, swapping shifts the pixel by `foreign_L(k) − hero_L(k)`, not by the `foreign_L(k) − home_L(k)` the strip was tuned for. Up to 0.082 of lightness (more than two average home ramp steps, which are 0.036) goes missing or is added, differently at each slot.
2. **The gaps between slots differ, and gaps are what keep parts apart.** Steps between neighbouring slots, hero against home: slots 1 to 2: 0.142 against 0.053; slots 2 to 3: 0.004 against 0.053; slots 13 to 14: 0.004 against 0.053; slots 10 to 11: 0.078 against 0.005. Hero slots 2 and 3, and 13 and 14, are near-equal in lightness, so two different parts (boots and dark parts, helmet and coat) read as nearly the same value. A foreign strip tuned to the home gap of about 0.05 there pulls those parts apart, and where the hero has a wide gap and the strip a narrow one (slots 10 and 11) it merges parts that were distinct.
3. **A slot carries a role and a hue as well as a lightness.** In the home palette slots 2, 3, 5, 7, 9 and 11 are the institutional greens (`home_palette.json`, `character.dominant_family`). Hero slot 5 is a coat colour, home slot 5 a green (DL-34 says so). A foreign strip authored as "home slot 5, shifted to another hue" is applied to a coat. Nothing in the strip says that slot 5 is both.
4. **The top slot is not the same kind of slot.** Hero slot 15 is the lens green, a hue accent that sits last only because its lightness (0.656) happens to be the highest. Home slot 15 is the lightest grey. A strip designed so that slot 15 is the brightest highlight turns the lens into a highlight.
5. **A hero sheet at origin 0 does not even show tan.** `chroma_palette_swap.gdshader:79-81` renders a home object (`origin_palette == 0`) through `home_lut`, unmodified. Pointed at the home strip, a hero's slot 5 is a home green, not the coat. Any option that keeps the hero in the swap needs the hero to have its own "home" strip first. This is the strongest reason the hero cannot simply be fed through the existing arrangement, and it is true however the lightness is arranged.

Equal rank gets the slots in order. It does not make `k` mean the same colour role, the same lightness, or the same gap.

---

## 4. A hero sheet beside a home sheet, both swapped at once (edge case)

- **One shared strip pair.** If one `home_lut` / `foreign_lut` pair drives both sprites, the hero is drawn in home colours at origin 0 and in foreign colours that were authored for home slots otherwise (§3, point 5). The coat turns green. DL-34 is undone.
- **One material per sprite.** `ChromaSprite` makes a `ShaderMaterial` per instance (`chroma_sprite.gd:57-61`), so each sprite can in principle hold its own strips. That works only if something sets them (Point 3), and it needs the hero sheet to be marked as hero so it gets the hero strips. Nothing marks it today. The shared inputs (`collapse_proximity`, `bleed_proximity`) can be the same for both, so the two sheets move in step.
- **One texture holding both.** `13-asset-pipeline.md` §3.3 packs per-archetype atlases in CI. If a hero sheet and home sprites were packed into one atlas, one texture would hold two palettes with one material and no per-pixel way to say which, and the "indexed preservation" check (§2, one expected palette per atlas) fails. Hero sheets would have to be kept out of home atlases (or in an atlas of their own).
- **Visual consequence of the lens green.** With the hero swapped, the lens either stays `#00b004` (strip slot 15 equal in every strip) or follows the foreign strip. Beside a home sheet it is the only saturated green on screen at low proximity. DL-34 already records that this colour weakens the home/foreign chroma signal (chroma 176 against about 45) and proposes that no foreign palette use it (proposed, not decided).

---

## 5. Options

None is chosen here. The three below are the card's minimum; a fourth that mixes them is noted at the end.

### Option A: separate strips for the hero

The hero has its own home strip (their palette) and one foreign strip per `origin_palette` value, built to the hero's own slots. The shader stays as it is; the sprite picks which strips to bind. This is the arrangement DL-34 already proposes.

- **What P-4 would have to say.** "Index `N` means palette slot `N` of the palette the asset declares, at the same ramp position. Every asset of one palette family is swapped through strips of that family, with the same slot count and the same per-slot role." It must name the families (home, hero) and say how a sheet declares its family. Today's text (one canonical slot set for every asset, `13-asset-pipeline.md:72`) says nothing about families, so as written the hero violates it.
- **Files that change.** `docs/design/13-asset-pipeline.md` (§3.0 P-4, §2 index semantics row); `docs/decision-log.md` (a new entry settling DL-34's open point); `tools/asset-gate/src/asset_gate/palette.py` and `palette_register.py` (a per-family slot set, which `HERO_PALETTE_FILE` already starts); new hero strip files (home strip plus one foreign strip per foreign palette) under `assets/final/palette/`; `client/chroma_sprite.gd` (choose strips by family); plus the work in §6.
- **The lens green.** Slot 15 of the hero's home strip is `#00b004`. DL-34 proposes the same green in all of the hero's strips. Then it never changes during a swap, and it is a foreign-palette colour by the strip's own presence. That conflicts with DL-34's other proposal that no foreign palette uses it, unless "foreign palette" is taken to mean "the palette of a foreign object" and not "a strip foreign to home". That definition would have to be written down. If instead the lens follows the foreign strip, the proposal "same green in all" is dropped.
- **Cost.** New authored colours for every foreign palette, once per family. Slot 0 and 1 of those strips need their own rule (§2).

### Option B: reorder the hero's slots

Renumber the hero's colours so hero slot `k` means what home slot `k` means.

- **What it can and cannot do (calculated).** The hero palette is already in lightness order, so slot `k` already has rank `k`. In one dimension, sorting both lists is the arrangement that minimises total lightness difference, so no other order does better on lightness. Reordering by lightness changes nothing. Reordering by anything else (so that coat colours sit in home's green slots, for instance) breaks the "dark to light" rule that DL-34 and P-4 both state and makes the hero's gaps worse.
- **What P-4 would have to say.** It would need to promote role and hue to part of the meaning of a slot ("slot `N` is the `N`th lightness *and* this role"), which the home palette cannot satisfy either (its slots have no roles, only `ramp-NN` names).
- **Files that change.** The hero palette file (which is marked "do not reorder or renumber"), every hero sheet already generated, the hero's generator, `DL-34`'s table, and the gate. Each existing hero sheet would need regenerating, since the indices are in the files.
- **The lens green.** It stays at slot 15 if the ramp rule survives, which puts the lens at the home highlight's slot and invites the confusion in §3, point 4. If the rule is dropped, it can go anywhere, including a slot the foreign strips are authored to leave alone.
- **By itself it does not work.** Even with perfect alignment the hero would still be drawn through the home strip at origin 0, in home colours (§3, point 5). B is only useful combined with A (so that one foreign strip can serve both families) and does not stand alone.

### Option C: leave the hero out of the swap

Hero sheets are drawn as they are decoded, with no palette-swap material. They keep their own palette and only the gate's membership check applies to them.

- **What P-4 would have to say.** Add a scope line: "P-4 binds every asset that is drawn through the palette swap. Assets declared swap-exempt (the hero's sheets, DL-34) are held to their own palette's membership check instead." The exemption would be listed, not open-ended.
- **Files that change.** `docs/design/13-asset-pipeline.md` (§3.0 scope sentence); `docs/decision-log.md` (a new entry); `tools/asset-gate/.../palette_register.py` and the index-semantics check, to skip hero sheets for P-4 (the register already narrows hero sheets by path). No shader, no `chroma_sprite.gd`, no strip files, no change to any hero sheet or to the hero palette.
- **The lens green.** It never changes. It is not in any foreign strip, so DL-34's "no foreign palette uses the lens green" holds without a definition. DL-35's note that the home/foreign signal is weakened still applies on screen.
- **What it costs.** The hero does not reflect the collapse clock. As the world goes chromatically violent, the hero keeps the same tan coat and green lens. That may be the intent (the vision says the swap is for things that "bled in", `01-vision.md:211`, and the hero did not) or it may not; this is a design call.

### A fourth, not costed here

One 32-slot strip holding both families, with a per-sprite slot offset, keeps one shader and one material, and needs the shader to take an offset it does not have today. It is the cleanest P-4 text ("one global slot set") and the biggest change. It is listed so it is not forgotten.

### Proposal

**C, for now.** This is a proposal. **Approving this card accepts the findings in §1 to §4. It does not choose an option, and the choice is still a person's.**

Reasons:

- C is the only option that needs nothing the repo lacks. A needs authored foreign strips that do not exist and a family definition P-4 does not have; B cannot meet its own aim alone.
- The hero is native to the world, and the vision text scopes the swap to what "bled in" (`01-vision.md:211`).
- It keeps the lens green out of every foreign palette, which settles DL-34's open proposal without a new definition.
- It is reversible. C does not touch a hero sheet or the hero palette, and the hero palette is already marked "do not renumber". Moving to A later needs no regeneration, only the strips and the family text.
- What C gives up is the hero reacting to the clock. If that matters, choose A instead.

---

## 6. What must be built before any palette swap works in the game, whichever option is chosen

Nothing below is changed by this card.

1. **Choose one shader and one strip contract.** Two shaders with different slot encodings (`n/15` against `n/255`), widths (16 against 256), alpha handling and mix curves cannot both be right (§1, point 2). One has to be retired or merged. `client/tests/test_signal_tower.gd:251-260` pins `chroma.gdshader`'s text and would change with it.
2. **Make a texture that really holds slot numbers.** Godot decodes an indexed PNG to colours (Point 1), so a build step must write the slot-number texture, for example an 8-bit single-channel PNG whose value is `n` or `17 × n` to match the chosen shader, from the same indexed source the gate checks. The atlas step (`13-asset-pipeline.md` §3.3) must emit it as well, deterministically. Recovering the slot from the colour inside the shader is the alternative, and it fails on duplicates (hero slots 0 and 1) and on any two near colours.
3. **Import settings for that texture.** Nearest filtering, no mipmaps, lossless storage, and no colour-space conversion on the stored value. A linear filter or a lossy format invents slot numbers (§2). Whether Godot applies any conversion on this import path is not verified here.
4. **Alpha from the source.** Decide where silhouette alpha comes from once the slot texture replaces the colour PNG (tRNS lives in the indexed file). The slot texture needs an alpha channel or a second texture, because slot 0 is the only transparent index.
5. **Strip textures in the chosen width, and at least one foreign strip.** The repo has only the home strip (16 × 1, `home_palette.png`). No foreign palette is defined anywhere. Padding behaviour for a 256-wide strip holding 16 colours has to be defined.
6. **An `origin_palette` to strip mapping, in `shared/`.** `origin_palette` is a `SMALLINT` on the server (`server/migrations/007_items.sql:27`). Its ids and the strip each one selects are shared by client and server, so they belong in `shared/` (the repo's single source of truth), not in the client.
7. **Make `ChromaSprite` bind the strips,** per sprite (`home_lut`, `foreign_lut`, or the retained shader's names), and put one in a scene with the clock drivers connected. Today no scene uses it and no driver is connected (Point 3).
8. **An engine-side test that reads pixels.** The current tests check that the shader loads, that `ChromaSprite` extends `Sprite2D`, and a GDScript copy of the maths (`client/tests/test_chroma_shader.gd`, `test_T0122_bleed_alpha_ramp.gd`). None renders a sprite and compares colours, so none would notice the failures in §2. The "calculated" cells of §2 should be confirmed on a Godot build.
9. **A gate check that the slot texture and the indexed PNG agree,** so a regenerated sheet cannot drift from its slot texture.
10. **Decide what the hero does** (§5) before the hero's sheets are bound to anything.

---

## 7. Not in this document

- No shader, palette, P-4 text, DL-33 or DL-34 entry was changed.
- The foreign palettes themselves. Their colours, count and their relation to DL-1 are separate.
- Whether the hero should react to the collapse clock at all. §5 sets out what each option costs; the answer is a person's.
- This document is not linked from `docs/DESIGN.md`, because the diff for this card is this one file.

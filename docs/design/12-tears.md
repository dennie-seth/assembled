# 12 — Tears

> **Author:** Claude · **Reviewed:** pending · **Status:** v2, locked — chain/pocket tears added
> Related: **01 Vision** §3 (core loop), §7 (anchor tags), **02 Notes System**, **07 Items & Economy** §7, **08 Invariants** INV-12, **GDD-OPEN** A-II
> **Purpose:** define the core-loop verb. Currently a noun in a diagram (`01` §3) — this resolves it.

## 1. What a Tear Is

A tear is a **declared anchor tag**, same mechanism as notes and items (`01` §7): `(archetype_id, tear_tag)`. Every variant of an archetype must implement every tear tag the archetype declares — same **INV-12** build-time check as any other anchor tag.

No new placement system. A tear is structurally identical to a note/item anchor; only the verb performed there differs.

## 2. Frequency

**Rare, deliberate set-piece: 1–3 per run.** Not a room-to-room connector — normal traversal (doors, ladders, switches, `11` §5) stitches the run's rooms together. A tear is a distinct, weightier action layered on top, matching the pillar's "deliberate, costly, dangerous" framing (`01` §3) rather than ambient movement.

## 3. Crossing

| Property | Answer |
|---|---|
| **Danger** | What's beyond the tear — a hostile room/pocket, or the next archetype. Not a hazard in the crossing act itself. |
| **Cost** | **Pocket tears:** none mechanical, risk of death is the cost (`11` §4). **Chain tears:** a held rare-tier item (DL-13), same semantics as an item-locked door (`10` §3) — see §3a. |
| **Trip type** | **Round trip** — player returns through the same tear after recovering something. |
| **Reuse** | **Re-crossable.** Not consumed after first use — a player may cross the same tear multiple times within a run. |
| **Room budget** | The room beyond **counts toward** the run's up-to-18-room total — specifically, as one of the archetype's own authored 5–8 rooms (`01` §7), never an addition on top. |
| **Tags per archetype** | **Fixed at one** tear tag per archetype. |

### 3a. Chain vs. Pocket Tears

A run's 3 archetypes have an implicit **sequence** — tears are what connect them.

| Type | Where | Cost | Leads to |
|---|---|---|---|
| **Chain** | Archetypes 1 and 2 in the run's sequence | A held rare-tier item (DL-13) — same unlock semantics as an item-locked door (`10` §3) | The **next archetype's** own entry room — rendered in **home palette**, not foreign. It's still your own dying universe, just further in |
| **Pocket** | Archetype 3 (terminal) only | Free — risk of death is the only cost | A self-contained **foreign** pocket — authored dressing, foreign `origin_palette`, genuinely from elsewhere. There's nowhere further to chain to |

**Chain-tear key semantics match an item-locked door exactly** (`10` §3): using the key sends it on to another player (`transfer`, never `destroy`; if there is no other player, it lands in the user's own universe, DL-38), and the tear then stays open for **about one week for this identity and variant, not only for this run** (DL-13) — it does not re-lock per crossing. If the week ends during a run, the tear stays open until that run ends, unless the universe collapses first. A key used on a tear that is already open is refused: the player keeps the key and the tear keeps its expiry time (DL-38). Placement budget lives in `16` §2.

**Consequence for foreignness:** only pocket-tear content is thematically "foreign." Crossing a chain tear is not a bleed-through from another player's universe — it's progression within your own assembled run. This keeps chroma's meaning singular: intensity still tracks collapse proximity only (`01` §8), not archetype transitions.

### Content beyond the tear

**Both authored and player-sourced.** The room itself is authored per-archetype "pocket" dressing (no procedural generation, per `01` §10 non-goals) — but what's found inside (notes, items) is populated from the same player-left content pool as any other anchor.

### Reward accounting

Same rule as ordinary puzzle rewards (`07` §4, `11` §6): the reward of a pocket tear draws from the **existing capped spawn pool** — a delivery point, not a new source. Crossing a tear never makes an item. The exception for chain-tear keys belongs to their puzzles (`11` §6), not to the tear. This matters more here than for puzzles: round-trip + re-crossable means a player could revisit the same tear repeatedly in one run. Accounting stays identical regardless of revisit frequency, so INV-6 holds without special-casing.

## 4. Leave a Trace

Reuses the existing notes/exchange system (`02`, `07` §7) — no new object. After crossing, recovering, and returning, the player leaves a note or offering anchored at the tear tag, same as any other anchor.

*Audio note:* tear rooms are the highest-pressure content in a run, so they are poor candidates for a `music_cue` tag — music is better spent marking low-pressure set-pieces (**13 Asset Pipeline** §4.1).

**"Someone else's trace opens your next tear" (`01` §3) is thematic, not a hard gate.** A pocket tear can always be crossed; a chain tear needs its key while it is not open (§3a). The line describes the emergent value of the network — what you find beyond a tear is shaped by what others left there — not a blocking precondition. No exception logic required.

## 5. Open

None — TR-1 through TR-4 resolved. A-II is closed for the vertical slice.

## Changelog

| Date | Change | Author |
|---|---|---|
| 2026-08-01 | Initial — tear defined as anchor tag, frequency, crossing properties, trace framing resolved for A-II | Claude, rev. pending |
| 2026-08-01 | v1 locked — room budget, content sourcing, tag count, re-crossability, reward accounting resolved | Claude, rev. pending |
| 2026-08-02 | cross-ref added — tear rooms are high-pressure, so `music_cue` placement belongs elsewhere (`13` §4.1) | Claude, rev. pending |
| 2026-08-02 | ~15-room reference updated to up-to-18-room budget (`01` §7) | Claude, rev. @DennieSeth |
| 2026-08-03 | Clarified: the pocket counts as one of the archetype's own 5–8 rooms, not on top — guards against the Signal Tower overflow bug | Claude, rev. @DennieSeth |
| 2026-08-03 | v2: **§3a added — Chain vs. Pocket tears.** A run's 3 archetypes have a sequence; chain tears (archetypes 1–2) connect onward via a unique-keyed unlock, the terminal archetype's tear stays a free pocket. Foreignness reserved for pocket content only — chroma stays a single-purpose collapse signal. Raised against `14`'s Records Room redesign | Claude, rev. @DennieSeth |
| 2026-12-28 | **T-0493: chain-tear cost (§2 table, §3a table) is a held rare-tier item**, per DL-13 (standing per DL-14 and DL-17); it said unique | Claude, rev. pending |
| 2026-12-31 | **T-0522: §3a states the chain-tear key's transfer and duration** — `transfer`, never `destroy`; about one week per identity and variant, not per run (DL-13); open until a run under way ends (DL-38). **§4** no longer says tears are always crossable. The key is a rare-tier puzzle reward; Climax rooms are independent of it (DL-17). **1 January 2027, after the review of PR 526:** §3a says where a used key goes when there is no other player; §4 separates pocket rewards from keys (DL-38) | Claude, rev. pending |

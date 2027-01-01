# assembled

**Author:** Claude (Opus 5)

## Big picture

An async-multiplayer "notes" game. Players drop short messages in the world
for others to find. **Zero free-text UGC, ever** — every note is assembled
from a template + word slots, enforced at the database schema via FK
constraints (`template_id`, `slot_a`/`slot_b` reference immutable lookup
tables). Arbitrary text is *unrepresentable*, not just filtered.

Monorepo: Kanban board, C++ server, Godot client, and asset/audio pipelines
all live here. `shared/` is the single source of truth for note templates, word
lists and their IDs — client and server both include it. Violating this = desync
bugs that only appear in prod.

Full plan: [docs/PLAN.md](docs/PLAN.md). Branching: [docs/branching.md](docs/branching.md).

## Repo layout

```
/
|- CLAUDE.md                 # this file
|- CREDITS.md
|- LICENSE
|- .claude/
|  |- rules/                 # path-scoped instructions (load on demand)
|  |  |- cpp.md              # paths: ["server/**","client/**"]
|  |  |- js.md               # paths: ["tools/**"]
|  |  \- assets.md           # paths: ["assets/**"]
|  |- agents/                # subagent defs
|  \- skills/                 # procedures the agents follow
|- docs/
|  |- PLAN.md                # source-of-truth dev plan
|  |- branching.md
|  |- env-inventory.md
|  |- DESIGN.md              # index -> design/*
|  \- design/
|     |- 01-vision.md
|     |- 02-notes-system.md
|     |- 03-net-protocol.md
|     |- 04-data-model.md
|     |- 05-art-direction.md
|     \- 13-asset-pipeline.md # art and audio; DESIGN.md lists the rest
|- tasks/                    # cards as files; the live board uses a database
|- tools/
|  \- board/                 # Node: Kanban + agent console
|- server/                   # C++ Drogon + Postgres
|- client/                   # Godot project + GDExtension
|- shared/                   # template tables (C++ hdr-only)
|- assets/
|  |- src/                   # generation workflows + prompts (versioned)
|  \- out/                   # generated (gitignored except curated finals)
\- .github/workflows/
```

## Build / run (per subsystem)

- `tools/board` (Phase 1): Vite + Vitest, npm scripts. `npm run dev`, `npm test`.
  Deploying the live board service: `npm run deploy` — see
  [tools/board/DEPLOY.md](tools/board/DEPLOY.md) (stops the systemd service before touching
  the working tree, merges `--no-ff`, health-checks).
- `server` (Phase 4): CMake + Drogon + libpqxx, doctest. `cmake --build build`, `ctest`.
- `client` (Phase 5): Godot 4.x + godot-cpp via SCons. `scons`, open in Godot editor.
- Dev Postgres (Phase 4): `docker compose up` (dockerd/moby, not containerd).

## Conventions

- **TDD, non-negotiable.** Test file committed before implementation. Red -> green -> refactor.
  The one exception, for a test that a review found missing, is in
  [conduct.md](.claude/rules/conduct.md).
- **DRY/SOLID.** One reason to change per module. Depend on interfaces, not impls.
- **Branching:** git-flow (`main`/`develop`/`feature/*`/`release/*`/`hotfix/*`)
  plus a dedicated `art/*` line for assets, strictly additive. See
  [docs/branching.md](docs/branching.md). One branch per task.
- **Network binding:** all local tools (board server, PTY bridge, etc.) bind
  `127.0.0.1` only. A PTY bridge on `0.0.0.0` is a remote shell for the LAN.
- **`shared/` is the single source of truth** for note templates, word lists
  and their IDs, and for any struct that client and server share. Never
  duplicate a template ID or shared struct layout elsewhere.
- **Asset license allowlist:** generated assets only from the model licences
  listed in `.claude/rules/assets.md`, under the conditions there. No CC-BY-NC weights (MusicGen, AudioGen) —
  this repo is public; NC would poison forks. Every generated asset has an
  entry in `ASSET_PROVENANCE.md`: `model + license + prompt + seed`, or for a
  Blender render its Blender version, scripts, references and licences.
- **Scripted Blender renders are the second permitted origin of shipped 2D
  art (DL-33 in [docs/decision-log.md](docs/decision-log.md)),** beside
  diffusion samples. They have their own reference and provenance rules, and
  the player's sheets have their own palette (DL-34). See the Blender section
  of `.claude/rules/assets.md`. A script that draws directly into a sprite is
  still forbidden.
- **Per-attempt run-id traceability and commit cadence for asset/GPU cards
  is a mechanism, not prose.** The board sets `BOARD_RUN_ID` for every run
  (also documented in the implementer's own prompt). Two mechanisms record
  it, one per side of the pipeline — a card should use whichever one its own
  generation path actually calls, not restate the rule as prose:
  - **Board/JS side:** `tools/board/src/lib/attemptRecorder.js`'s
    `recordAttempt` — it stamps the provenance sidecar and a structured
    attempt-log row with that run id and commits exactly that attempt's
    evidence as one commit, so per-attempt commit cadence never depends on
    an agent remembering to commit mid-run.
    `tools/board/src/lib/attemptCommitCadence.js` is the mechanical backstop
    `checkDeliverable.js` runs at review time: two different attempts'
    frames sharing one introducing commit is a FAIL.
  - **Python asset-generation side (the actual production path under
    `assets/src/**`):** `comfy_client.provenance_sidecar`'s
    `resolve_run_id()` (reads `BOARD_RUN_ID`, `None` outside a board run,
    never fabricates one) and `write_provenance_sidecar`'s `run_id=` keyword
    (an explicit key, `null` when there was none — distinct from leaving the
    keyword out entirely, which preserves a sidecar writer's pre-T-0396
    behaviour). A per-card generator script threads `resolve_run_id()` into
    its own provenance dict and attempt-log row the same way
    `gen_player_profile_forward_limb_reference_T0394.py`'s `run_attempt`/
    `append_attempt_log` do — that is the reference example new generator
    scripts should copy, not the JS module above.
- **Credit:** every Claude-authored commit carries
  `Co-authored-by: Claude <noreply@anthropic.com>`. Docs carry an `Author:`
  line. `CREDITS.md` rolls this up per subsystem.
- Path-scoped rules load on demand from `.claude/rules/` — see below.

## Invariants / do not touch

- Never add a free-text field a player can populate. Notes are always
  `template_id` + slot FKs. This is the entire point of the game.
- Never commit generated intermediates under `assets/out/` — it's
  gitignored on purpose; only curated finals under `assets/final/` are
  committed.
- Never touch two binaries in the same `art/*` branch merge conflict by
  editing — pick a side. Binary merges have no textual resolution.
- Never add Git LFS patterns for images: they use plain git (settled
  2026-08-01, `docs/PLAN.md`). See `.gitattributes`.
- A working agent never moves a Kanban card to `done`. A card reaches `done`
  when its PR has merged into `develop`, which the board records itself, or when
  @DennieSeth moves it. A card with `requires_approval` stays in `review` even
  after the merge, until `docs/board-invariants.md` §10 is satisfied.

## Pointers

- Full plan, phase breakdown, data model, API shape: [docs/PLAN.md](docs/PLAN.md)
- Branching + binary asset policy: [docs/branching.md](docs/branching.md)
- Design docs index: [docs/DESIGN.md](docs/DESIGN.md)
- Merge rule and quiet hours, in force: [docs/design/working-agreement.md](docs/design/working-agreement.md)
- Environment inventory (dev machine): [docs/env-inventory.md](docs/env-inventory.md)
- Path-scoped conventions: `.claude/rules/cpp.md`, `.claude/rules/js.md`, `.claude/rules/assets.md`

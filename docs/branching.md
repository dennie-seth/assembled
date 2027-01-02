# Branching Model

**Author:** Claude (Opus 5)

We use git-flow, plus a dedicated `art/*` line for asset work.

```
main        tagged releases only          CI: full build + upload artifacts
develop     integration                   CI: build + test every push
feature/*   one per task                  feature/T-0042-taskstore-parser
art/*       asset work                    art/tileset-forest, art/ui-icons
release/*   version stabilisation
hotfix/*    cut from main
```

Repo-local git-flow config (`git config --get-regexp gitflow`):
- production branch: `main`
- integration branch: `develop`
- prefixes: `feature/`, `bugfix/`, `release/`, `hotfix/`, `support/`

## Phase 0 exception

**History only: it no longer applies.** Phase 0 was consolidated into a single
`feature/phase-0-foundation` branch and one PR into `develop`. Branch-per-task
has been the rule since Phase 1: one `feature/T-NNNN-short-slug` branch per card,
cut from `develop`, in the card's own worktree (`.claude/rules/conduct.md`, git-flow).

## Card status <-> git state

Enforced by the Agent Runner starting Phase 2:

| Card | Git |
|---|---|
| `ready` | no branch |
| `in-progress` | branch cut from `develop`, agent runs in its own worktree |
| `review` | PR open -> `develop` |
| `done` | merged, branch deleted |

Worktrees are what make parallel agents safe — two agents never share a checkout.

## `art/*` binary asset policy

Rules, in priority order:

1. `assets/out/` is gitignored. Generation is reproducible from `assets/src/`
   (workflow JSON + prompt + seed + model hash), so intermediates are never
   committed.
2. Only **curated finals** enter git, under `assets/final/`.
3. `art/*` branches are **strictly additive** — new files only. Two branches
   must never touch the same binary. Binary merge conflicts have no
   resolution short of picking a side.
4. One `art/*` branch = one coherent asset set (a tileset, an icon pack),
   merged whole.

### Git LFS

Settled with art direction on 2026-08-01. `.gitattributes` holds the exact patterns.

- Images -> pixel art, sprites are single-digit KB. Plain git; LFS is pure
  overhead.
- Audio -> MB regardless. LFS from day one for `assets/final/audio/**`.
- LoRA weights and checkpoints under `assets/final/` -> LFS.

## Pre-push hook (T-0036)

`.githooks/pre-push` runs a fast local subset of CI before a push leaves
your machine: `tools/board` lint + test, and the `server/` doctest unit
tests (no Postgres container — that part of CI only runs on GitHub).
Cold, it takes well under a minute (~13s on the dev box, less once the
CMake build dir already exists from a prior run).

**Install** (once per clone):

```sh
git config core.hooksPath .githooks
```

**Bypass** for a single push (e.g. a WIP branch, or you know CI will
catch it anyway):

```sh
git push --no-verify
```

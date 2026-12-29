---
name: verify
description: Runs the changed subsystem's test suite, linter, and build, and reports a green/red result with output. Used by implementers before handoff and by the reviewer during VALIDATION.
---

# verify

Runs the check appropriate to whichever path(s) a card actually touched.
Never run an unrelated subsystem's suite just because it's convenient —
that wastes time and produces a verdict about code nobody changed.

## Steps

1. Determine touched paths from the worktree's diff against `origin/develop`
   (`git diff origin/develop...HEAD --name-only`), or against the base your
   prompt names.
2. Run the matching command(s):

   | Paths | Command |
   |---|---|
   | `tools/board/**` | `cd tools/board && npx vitest run && npx eslint .` (an agent without the `npx eslint` grant runs `npm run lint` there instead) |
   | `tasks/**` (planner backlog changes) | `node tools/board/scripts/validateBacklog.js` (or `npm run validate:backlog` from `tools/board`) — validates the whole backlog as a set, not just the changed files |
   | A Python package (dir containing `pyproject.toml`: `tools/asset-gate`, `tools/comfy-client`, `tools/audio-agent`, `tools/gen-client-base`, `tools/palette-extract`, `tools/sim`, `assets/src/audio`, `assets/src/lora`, `assets/src/tiles`, `assets/src/ambience_synth`, `assets/src/character`) | from that package's directory: `python3 -m venv .venv && .venv/bin/pip install -e ".[dev]" && .venv/bin/pytest && .venv/bin/ruff check .` — the lint here only reads; an implementer runs auto-fixes earlier, before committing (`.claude/rules/python.md`). The command **must actually be run**; a test failure or lint error is a FAIL, and not running it at all is also a FAIL, never an "unverified" pass |
   | `server/**`, `shared/**` (C++ side) | Code-enforced via `verifyRouter.js`'s `server-db-verify` route: bring up the compose Postgres, export `DATABASE_URL`, a from-scratch `cmake` configure+build (so `doctest_discover_tests`' build-time skip check actually sees `DATABASE_URL`), confirm all three DB-gated tests registered with `ctest -N`, then `ctest --test-dir build --output-on-failure` -- a DB-gated test that skips or never registers is a **FAIL**, not an unverified pass (the T-0043 gap: skipped locally, passed review, 10/22 failed in CI against live Postgres). Also `clang-format --dry-run --Werror` on changed files. |
   | `client/**` (GDExtension C++) | `scons` + `clang-format --dry-run --Werror` on changed files |
   | `client/**` (`.gd`/`.tscn`) | Headless Godot test scripts under `client/tests/`; gdUnit4 is not installed. For any changed `client/tests/*.gd` file specifically, this is code-enforced via `verifyRouter.js`'s `client-godot-verify` route: `cd client && timeout 600 godot --headless --script tests/<file>.gd` — **always timeout-wrapped, never bare**. A test that never calls `get_tree().quit()` hangs indefinitely otherwise (T-0185); `timeout` killing the run is itself a FAIL, not an unverified pass. |
   | `server/**/migrations/**` | apply `up` then `down` then `up` again against a throwaway `docker compose` Postgres — must be idempotent and error-free |

   A diff touching more than one of `tasks/**`, `tools/board/**`, a Python
   package, and `server/**`/`shared/**` (e.g. a planner run that also
   required a validator fix, or a card that touches both `comfy-client` and
   `audio-agent`) runs every matching row, not just one — one `python-verify`
   step per Python package touched. See `tools/board/src/runner/verifyRouter.js`
   for the code-enforced version of this routing, injected directly into the
   reviewer's prompt as a `## Required verification for this diff` section
   for these paths.

3. Capture full output, not just the exit code — a FAIL verdict downstream
   (in the `review` skill) needs the actual failure text, not "tests
   failed."
4. Report **green** (all commands exited 0) or **red** (any command
   failed or could not run), with the command output attached. If a command
   could not even start (denied, missing dependency, build environment
   broken), say so and name what was missing. For the reviewer that is a
   FAIL, never `blocked`.

---
paths: ["**"]
---

# Conduct

Global rules that apply regardless of which subsystem a card touches. Every
agent — implementer or reviewer — loads this file. These are the
non-negotiables from `docs/PLAN.md` §0 and `CLAUDE.md`; the path-scoped rule
files add to this, they never relax it.

- **TDD, test-first.** The test file is committed before the implementation
  it tests. Red -> green -> refactor. A test written after the code it's
  testing proves nothing and does not satisfy this rule, with one exception.
  **A test that a review found missing** may be committed after the code,
  but only if a commit message on the branch says all of this:
  - which test it is, that it came after the code, and which review asked
    for it (a FAIL verdict on the card, or a review of the pull request);
  - that the test passes with the code and failed without it for the expected
    reason: on which version it was run (an earlier commit without that code,
    or a scratch copy with it taken out), and which assertion failed. An
    unrelated failure or a missing file or import does not count.

  The exception is only for missing coverage of code that was already
  committed when the review looked at it. Never leave a known test for the
  review to ask for. A test for a code change that the review asks for still
  comes before that change. A late test that passes without the code does not
  meet the exception. History is not rewritten to hide the order. Short
  versions of the TDD rule in other files mean this rule. (Decided by Dennie
  on 31 December 2026, for every card from then on; the first two cases are
  PR 517 and T-0514.)
- **No free-text UGC, ever.** Zero fields a player can populate with
  arbitrary text. Every note is `template_id` + slot FKs, enforced at the
  database schema so arbitrary text is unrepresentable, not just filtered.
  This applies to every subsystem that touches player-facing data, not just
  `server/`.
- **Commit trailer.** Every Claude-authored commit carries
  `Co-authored-by: Claude <noreply@anthropic.com>`. Design docs carry an
  `Author:` line.
- **git-flow.** One branch per task, cut from `develop`:
  `feature/T-NNNN-short-slug`. Work happens in the card's own worktree. A PR
  targets `develop`, never `main` directly. See `docs/branching.md`.
- **A working agent never merges and never moves a card to `done`.** `review`
  is the last state a run can reach: a PASS verdict moves a card to `review`,
  not `done`. This holds for every implementer agent and for the `reviewer`
  agent alike. The board moves the card to `done` itself once its PR has merged
  into `develop`. A card with `requires_approval` stays in `review` even then,
  until `docs/board-invariants.md` §10 is satisfied.
- **Provenance for every generated asset.** Any asset produced by the
  `assets` or `audio` agent gets an `ASSET_PROVENANCE.md` entry before the
  card can leave `in-progress`. No exceptions, no "will backfill later." The
  entry logs `model + license + prompt + seed`. For a Blender render it logs
  Blender version, scripts, references and licences instead: see the Blender
  section of `.claude/rules/assets.md`.
- **Redirect stdin on any shell command that might read it.** A bare
  `grep pattern file`, `read`, `cat` with no argument, or anything else that
  falls back to reading stdin when its normal input is absent blocks
  forever in this environment — Bash tool commands do not get stdin closed
  automatically, so a command with no writer on the other end just hangs
  (this wedged a live run for 30+ minutes, T-0117). Always redirect
  explicitly, e.g. `grep pattern file </dev/null` or `cat file </dev/null`,
  whenever a command's behavior on missing input is unclear. The board's
  own inactivity watchdog (`runOrchestrator.js`) is a backstop that kills a
  run gone silent, not a substitute for writing commands that can't hang in
  the first place.
- **A card's stated deliverable is what must exist, not code that could
  produce it.** Most cards deliver code and passing tests are the
  deliverable's own evidence. A card with `deliverable_type: artifact` in
  its frontmatter is different: its real output is a produced file — an
  asset, a doc, a fetched/generated file attached to the ticket — and no
  amount of green tests around the code that would produce it substitutes
  for the artifact actually existing. Green, even fully-passing, tests that
  mock away the actual side effect (a network fetch, a file write, an
  upload) prove the code *could* work, not that it *did*. See T-0136: an
  uploader CLI shipped with fully mocked tests and clean lint, and not a
  single image was ever actually fetched or attached. This check no longer
  depends only on `deliverable_type` being set correctly: `verifyRouter.js`'s
  `resolveDeliverableRoute` also fires when the diff itself adds/updates a
  file under `assets/final/**`, `assets/src/concept/**`, or
  `assets/src/keyart/**` — a mechanical backstop for exactly the
  misclassification this repo has already seen (below).
- **A card with `requires_approval: true` in its frontmatter parks; you never
  approve it.** Its deliverable is usually *art direction*, as defined in
  `docs/board-invariants.md` §10, and it is finished only when a human has
  looked at the artifact and said yes. Produce the artifact, commit it, attach it to the
  card, and stop. Do **not** write an approval record anywhere (no
  `approved_by`/`approved_at` on the card, no approval entry in
  `docs/decision-log.md` or `ASSET_PROVENANCE.md`), do not mark the card done,
  and do not advance any card that depends on it. On a reviewer PASS the board
  parks the card in `review` and posts a `PARKED FOR HUMAN APPROVAL` comment
  saying so; the human approves by dragging it to Done or commenting
  `APPROVED`, and only then do its dependents unblock. Attempting to approve
  it yourself is refused (`docs/board-invariants.md` §10) — but the reason not
  to try is that the human verdict is the whole point of the card, not that
  the board happens to stop you.
  One exception, and never yours as the agent doing the work: on a card that is
  not art direction, the gate may be removed after Claude and Codex have both
  agreed in writing, by the steps in `docs/board-invariants.md` §10. Art
  direction stays with @DennieSeth.
- **Attach every produced deliverable to its card — not just to the repo.**
  A file committed to the repo is invisible to the board's own attachment
  pipeline (the card's Attachments list, the asset-export stager, Drive
  sync) until it is *also* uploaded through the attachments API, in
  addition to (never instead of) committing it under its normal path:
  ```
  node tools/board/scripts/agentCurl.js POST \
    "http://127.0.0.1:4173/api/tasks/<id>/attachments" \
    -F "file=@<path-to-the-produced-file>"
  ```
  (`agentCurl.js` is the scoped HTTP client the `assets`/`audio` agents are
  granted in place of raw `curl`: it forwards every flag to `curl` untouched
  but refuses any mutating call against the board's own task API. See
  `tools/board/src/lib/agentCurlPolicy.js`. An agent that finds itself
  reaching for the board API to change a card's state has already gone wrong
  -- that is the orchestrator's job, and routing around a denied tool call is
  a conduct violation in its own right, not a workaround.)
  Do this for every produced deliverable a card's story asks a human to see
  or approve — an image, an audio file, a document — the moment it's
  curated/finalized, before you commit and stop. This is non-optional for
  the `assets` and `audio` agents specifically (see their own
  `.claude/agents/{assets,audio}.md` Workflow steps), and for any other
  agent whose card produces a comparable shareable file. **This is not
  hypothetical**: T-0198–T-0200 (character sheets), T-0209–T-0211 (concept
  art), and T-0202 (an ambience bed) all shipped without this step —
  committed straight to the repo, never attached, invisible to the
  asset-export stager and Drive sync until a human noticed and attached
  them by hand. The reviewer's `checkDeliverable.js` gate (see above) now
  catches a repeat of this mechanically, but that is a backstop for a
  missed step, never a substitute for doing the upload yourself.

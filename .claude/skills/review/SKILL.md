---
name: review
description: The reviewer agent's VALIDATION checklist — run verify, audit the diff against path rules and conduct.md, and return one verdict (PASS, FAIL or NEEDS_HUMAN_DECISION) with specific notes. The board moves the card.
---

# review

The `reviewer` agent's procedure for the `VALIDATION` lifecycle state (see
`docs/design/agent-runner.md`). Read-only on source — this skill never
edits production code and never moves the card. Its only output is a verdict
with notes, in the format your prompt gives.

## Steps

1. **Run `verify`** for the paths the card's diff touches. A required
   check that cannot run (denied command, missing tool, unreachable
   dependency, broken environment) is a **FAIL** that names exactly what was
   denied or missing. `blocked` is never your verdict: the board sets it when
   a run cannot start, crashes or ends without a readable verdict, and after
   `NEEDS_HUMAN_DECISION`.
2. **Load the applicable rules.** `.claude/rules/conduct.md` always, plus
   whichever of `cpp.md` / `js.md` / `godot.md` / `sql.md` / `assets.md` /
   `planner.md` match the changed paths.
3. **Audit the diff** (`git diff origin/develop...HEAD`, or the base your
   prompt names) against those rules:
   - TDD evidence: was the test file committed before the
     implementation, and does it actually exercise the acceptance criteria
     — not just a happy-path smoke test? A test committed with the code or
     later is accepted only under the exception in `conduct.md` (a review found it
     missing, and a commit message on the branch shows that it fails without
     the code).
     (Not applicable to a `planner` diff — its "tests" are the backlog
     validator, covered above.)
   - `conduct.md`: no free-text UGC surface added; commit carries the
     `Co-authored-by: Claude` trailer; branch is `feature/T-NNNN-*` off
     `develop`; any generated asset has an `ASSET_PROVENANCE.md` entry.
   - Path-specific: SOLID/DRY, getters/setters, Doxygen coverage for C++;
     typed GDScript and headless test coverage (`client/tests/*.gd`) for
     `godot.md` paths; up/down idempotency for `sql.md` paths; license
     allowlist + provenance for `assets.md` paths.
   - `planner.md` (`tasks/**` diffs — see `.claude/rules/planner.md`): no
     card's `status` field changed from the base branch (diff the frontmatter,
     not just the body — `status` is runtime state the planner must never
     touch); no card was deleted (an obsolete card gets an in-body note
     instead, the file stays); every rewritten/new card cites a specific
     `docs/` reference, not invented scope; new ids follow the gap-tolerant
     `T-NNNN` scheme with no reuse.
4. **Audit the card's own Acceptance criteria and deliverable — separately
   from `verify` passing.** `verify` going green is not a verdict on its
   own; it says the check discipline was followed, not that the card's
   acceptance criteria were met.
   - Work through the card's `## Acceptance` checklist one criterion at a
     time (`reviewerPrompt.js` puts this list directly in your prompt via
     `buildAcceptanceCriteriaSection`). For each, cite concrete evidence —
     a command you ran, a file you inspected — not "the code looks
     correct." Any single unmet or unconfirmable criterion is a FAIL for
     the whole card. A card with no parseable Acceptance section at all is
     also a FAIL, not a skipped check.
   - Distrust a test that mocks away the very side effect a criterion
     requires (e.g. mocked `urllib`/`requests` so no real network call,
     file write, or upload ever happens) — a green suite built entirely on
     such mocks proves the code *could* satisfy the criterion, not that it
     *did*.
   - If the card's `deliverable_type` is `artifact` (its real output is a
     produced file — an asset, a doc, an attached image — not the code
     that creates one), run
     `node tools/board/scripts/checkDeliverable.js <id>` and treat a
     nonzero exit as a FAIL naming the missing artifact. This is the
     T-0136 gap: an uploader CLI shipped with fully mocked tests,
     ruff+pytest green, and not one image was ever actually fetched or
     attached — nothing checked for the attachment itself.
   - **Your prompt's exceptions win over this list.** It may name acceptance
     items as structurally unsatisfiable, or allow a pre-registered finding in
     place of a file. Follow it exactly there, and nowhere else. Run the
     deliverable command it gives, including `--require-artifact`.
5. **Return one verdict** in the format your prompt gives. The board reads it
   and moves the card.
   - **PASS** — `verify` green and the audit finds nothing disqualifying.
     The notes are a short summary of what was checked.
   - **FAIL** — `verify` is red, a required check could not run, or the audit
     finds a rule violation. Write specific notes: cite file and line, name
     the rule violated, don't just say "needs work."
   - **NEEDS_HUMAN_DECISION** — only when the card's own acceptance criteria
     raise a scope or design question you cannot resolve. State the question.
     Never use it for a defect or for a check you did not run.

## Hard stop

Never move a card. Never merge the PR. After a PASS the board moves the card
no further than `review`. The board completes the card after its PR merges, except a
card with `requires_approval`, which stays in `review` until
`docs/board-invariants.md` §10 is satisfied.

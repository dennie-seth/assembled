---
name: tdd
description: The ordered design -> failing tests -> green -> refactor loop every implementer agent follows before handing a card to the reviewer. Encodes the project's Definition of Done.
---

# tdd

The loop every implementer agent (`infra`, `server`, `client`, `assets`,
`audio`) runs for every card, in order. Do not skip or reorder steps — the
`reviewer` agent checks for TDD evidence specifically (see the `review`
skill), and "tests added after the fact" fails that check even if the tests
themselves are correct. The one exception is a test that a review found
missing: see "A test that a review found missing" below.

## Steps

1. **Design.** Re-read the card's Context and Acceptance sections. Identify
   which interfaces/modules are touched, and whether anything in `shared/`
   needs to change first (if so, that's a dependency — flag it rather than
   duplicating a struct or template ID locally).
2. **Write the failing test cases first.** Cover the acceptance criteria
   directly, plus the edge cases implied by them (empty/malformed input,
   boundary values, concurrent access where relevant). Commit the test file
   before writing any implementation.
3. **Watch it fail.** Run the subsystem's test command and confirm the new
   tests fail for the expected reason — not a typo, not a missing import. A
   test that passes before the implementation exists is testing nothing;
   treat that as a bug in the test, not a shortcut.
4. **Implement to green.** Write the smallest change that makes the failing
   tests pass. Do not add functionality the tests don't require.
5. **Commit the implementation now, before refactoring or self-verifying.**
   `git add -A && git commit` the GREEN state as its own commit as soon as
   it's written. Do not defer this until after step 6 or after the `verify`
   skill runs — self-verification can eat many turns chasing an unrelated
   tool/permission/environment problem, and an implementation left
   uncommitted while that happens is one crash or one dropped turn away from
   being lost entirely, with nothing on the branch to show for it. Commit
   first, then refactor/verify; a small follow-up commit for refactor or
   verify-driven fixes is normal and fine.
6. **Refactor.** With tests green, clean up naming, remove duplication,
   apply the path's rule file (SOLID/DRY, getters/setters, Doxygen for C++;
   typed GDScript for Godot; etc.) without changing behavior. Commit any
   resulting changes.
7. **Confirm the worktree is clean.** Run `git status --porcelain` and
   confirm it prints nothing. If it doesn't, you have uncommitted work —
   commit it before you stop. This is the actual Definition of Done, not the
   acceptance criteria alone: the reviewer only ever sees committed history,
   and uncommitted work is invisible to it.

## A test that a review found missing

Only when a FAIL verdict or a review of the pull request names a test that
is missing for code that is already committed (`conduct.md`, TDD):

1. Write the test, if it is not committed yet, and see it pass with the code.
2. See it fail without the code: run it on an earlier commit or with that
   code taken out, in a scratch copy, never by changing the branch. An
   assertion has to fail for the expected reason, not an import.
3. Commit the test, if it is not committed yet. That commit's message, or a
   later one on the branch, says for each such test which it is, that it
   came after the code, which review asked for it, that it passes with the
   code, on which version without the code it failed and which assertion
   failed for the expected reason. One message may cover several tests.

If the review also asks for a change to the code, the test for that change
comes first, as always.

## Definition of Done (from `docs/PLAN.md`)

- [ ] Tests written first, passing. A test that a review found missing: shown
      to fail without the code, in a commit message.
- [ ] Implementation committed (not just written — `git status --porcelain`
      is empty).
- [ ] `docs/` updated if behavior or interface changed.
- [ ] No TODO without a task ID (`// TODO(T-0042): ...`).
- [ ] Ready for the `verify` skill. Do NOT run `open-review-pr` yourself —
      an Agent Runner orchestrator drives the handoff to the reviewer's
      VALIDATION pass and pushes only after that verdict is PASS. That skill
      exists for interactive/manual use outside the orchestrator, not for
      agents running under it.

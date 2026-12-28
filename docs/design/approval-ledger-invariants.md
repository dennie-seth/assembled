# Approval ledger invariants (T-0452)

`tools/board/approval-ledger.json` is a committed snapshot of who approved which card. The board stays
the only approval authority (DL-27). The snapshot exists because CI cannot reach the board's database.

## Who writes it

| Writer | When |
|---|---|
| `src/runner/approvalLedgerRegen.js` | On a card PASS, **only for a provenance branch** (T-0504, below), before the branch is committed, if any card entry changed |
| `ops/exportApprovalLedgerScheduled.js` | Every 4 hours on `develop`, if an entry changed or the file is over 12 hours old |
| `scripts/exportApprovalLedger.js` | By hand on the board host |

All three build the file with `buildApprovalLedger` and refuse to write an empty one. Nobody edits it by
hand. After a merge conflict, regenerate it.

### Which branch gets a refresh (T-0504)

On a PASS the board works out the kind of branch from `ASSET_PROVENANCE.md`: it is a **provenance branch**
when that file differs between the merge base with `origin/develop` and the work about to be committed,
uncommitted changes included. Every other branch is **ordinary**.

- **Ordinary:** no refresh. The ledger is put back to its merge-base version, so the branch carries no change
  to it and git takes develop's copy on merge. If the ledger is absent at the merge base, an ordinary branch
  does not add it. It makes no commit when the ledger was never changed, and it never rewrites history.
  Two open PRs that each carried a refresh conflicted in this file whatever they were about (2026-12-27).
- **Provenance:** refreshed as before. If the refresh fails, or the store returns no cards, the PASS is not
  pushed and no PR is opened: the card is blocked with the reason.
- **Exempt:** the branch named exactly `board/ledger-refresh` (`LEDGER_REFRESH_BRANCH`) is never restored.
- **Refusal:** if the kind cannot be worked out, or the restore fails, the same happens as for a failed refresh.
  When the card already has a PR, its committed work is pushed to `recovery/<card id>-<short head>` and the
  PR's branch on origin does not move. If that push fails, the reason says the work is only on this machine.

Because ordinary PRs no longer refresh it, develop's copy is kept current only by the export timer and by
merged provenance PRs, so it can be some hours old. That is why a provenance PR must never go out with a failed
refresh.

## Who reads it

| Reader | What it relies on |
|---|---|
| `scripts/checkApprovalProvenanceDrift.js` (CI) | Entries for cards that `tasks/*.md` lacks are true. It fails if the file is over 24 hours old and was needed |
| `src/lib/approvalCheck.js` | Asks the board first. Only when the board is unreachable: a file under 5 minutes old stands in for it, and "approval not required" is trusted at any age |
| Both automatic writers above | `cards` can be compared with a fresh export to see whether anything changed |

## Invariants

| # | Invariant | Checked by |
|---|---|---|
| 1 | `version` is `LEDGER_VERSION`, `generated_at` is a date, `cards` is a non-empty list | `test/committedApprovalLedger.test.js` |
| 2 | Each entry has exactly the four `LEDGER_FIELDS`, with the right types | same |
| 3 | Ids are unique and sorted | same |
| 4 | `approved_by` and `approved_at` are both set or both null | same |
| 5 | `approved_by` is never one of the board's agent names | same |
| 6 | A date in the future counts as stale, never as fresh | `test/approvalCheck.test.js` and the tests of the other two age checks |
| 7 | **Every entry matches the board** | **Nothing that runs on a diff.** The writers make it true when they run |

A schema change must bump `LEDGER_VERSION`, which fails check 1 until the file is regenerated. A new
reader must add its row above, in the same pull request.

## Decision: no narrow route

A change to the ledger alone keeps running the full board suite.

- **Invariant 7 cannot be checked from the diff.** A forged but well-formed approval looks like a real one.
  Only a comparison with the live board can tell them apart, so a narrow route would leave out the
  invariant that matters most.
- **There is little to save.** On the board host the suite took 16 seconds and eslint 3 (2026-12-25).

The suite did have a gap. Until this change no test read the committed file: with agent-approved cards,
duplicate ids and broken entries in it, the results were the same as with the real one. The new test closes
that for invariants 1 to 5, and because it is part of the suite it needs no new route or permission.

`ci-board` still runs the full suite for every change under `tools/board/`, and
`ci-approval-provenance-drift` still runs for every ledger change.

## Known gap

A person can add the approval requirement to a card later. `checkApproval` asks the board first, so it sees
that at once. While the board is unreachable it trusts the ledger's "approval not required", and would miss a
requirement added since the last export. This is deliberate: the alternative is to stop every card that needs
no approval whenever the board is down. Such an answer carries `verified: false`. No entry's flag changed in
the 171 committed versions up to 2026-12-25.

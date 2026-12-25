# Approval ledger invariants (T-0452)

`tools/board/approval-ledger.json` is a committed snapshot of who approved which card. The board stays
the only approval authority (DL-27). The snapshot exists because CI cannot reach the board's database.

## Who writes it

| Writer | When |
|---|---|
| `src/runner/approvalLedgerRegen.js` | On every card PASS, before the branch is committed, if any card entry changed |
| `ops/exportApprovalLedgerScheduled.js` | Every 4 hours on `develop`, if an entry changed or the file is over 12 hours old |
| `scripts/exportApprovalLedger.js` | By hand on the board host |

All three build the file with `buildApprovalLedger` and refuse to write an empty one. Nobody edits it by
hand. After a merge conflict, regenerate it.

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

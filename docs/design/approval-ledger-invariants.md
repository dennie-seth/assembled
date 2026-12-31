# Approval snapshot invariants (T-0452, rewritten by T-0521)

The approval snapshot is a record of who approved which card. The board stays the only approval
authority (DL-27). The snapshot exists because CI cannot reach the board's database.

Since T-0521 it lives in exactly one place: the file `approval-ledger.json` on the data branch
`board/approval-data` of this repository. The old copy on `develop` is unused since T-0521, is no longer
refreshed, and is deleted by T-0547. Nothing reads it and nothing writes it.

## Who writes it

| Writer | When |
|---|---|
| `ops/publishApprovalSnapshot.js`, run by `ops/exportApprovalLedgerScheduled.js` | Every 4 hours on the board host, also when no card changed, so the date stays fresh. One new commit on top of the branch's head, pushed plainly (T-0520) |
| `npm run publish:approval-snapshot` | By hand on the board host. The first publication is made this way, with `--first-publication` |

Both build the snapshot with `buildApprovalLedger` (through `scripts/exportApprovalLedger.js`, which needs
an output path and writes nowhere else) and refuse to publish an empty one. Nobody edits the file by hand.
The branch's history is never rewritten.

No card PASS writes it: a PASS neither restores nor refreshes a ledger on any branch. The scheduled job runs
no git command in the board's checkout and never commits or pushes to `develop`.

## Who reads it

All readers use `src/lib/approvalSnapshotSource.js`, and none of them reads a file of the working tree.

| Reader | What it relies on |
|---|---|
| `scripts/checkApprovalProvenanceDrift.js` (CI) | Fetches `board/approval-data` from this repository, works out the commit SHA once (the head, or exactly the commit named by `BOARD_APPROVAL_SNAPSHOT_SHA`, which the data branch's workflow sets to the triggering commit; a value that is empty, short, not a commit id, not on the branch or not itself a commit fails and never falls back to the head), and reads the snapshot and its parent only by those two SHAs. The age limit `BOARD_APPROVAL_LEDGER_STALE_HOURS` is a finite number above 0 (unset or empty: 24), else the job fails before any git command. Entries for cards that `tasks/*.md` lacks are true. Fails, with the reason, when the snapshot is missing, not valid JSON or refused by `approvalLedgerProblems`, dated in the future, older than 24 hours (also when no claim needed it), or incomplete. Logs the commit SHA, the parent, the date, the age and the number of cards, or `unavailable` for what it could not read. A failed fetch fails the job; there is no other copy to fall back to |
| `src/lib/approvalCheck.js` (`scripts/checkApproval.js`) | Asks the board first. Only when the board is unreachable: the snapshot a plain `git fetch` last left in `origin/board/approval-data`, if `approvalLedgerProblems` finds nothing wrong and it is under `BOARD_APPROVAL_FRESHNESS_BUDGET_MS` (finite and above 0, else 5 minutes, with a note on stderr) old, stands in for it, and "approval not required" is trusted at any age. With no fetched snapshot the answer is "could not be verified", never approved |
| `src/runner/approvalLedgerWatch.js` (T-0505) | Reads `origin/board/approval-data` after a fetch of that branch, through the same `checkSnapshotCommit` as CI (a refused list, or a branch gone from origin, raises the alert with its reason). Alerts above 18 hours (every run publishes, so a healthy snapshot is a little over 4 hours old at most while the PC is on); CI refuses at 24. After any other failed fetch the last copy is judged but an open alert is not retired |

### What "incomplete" means

The publisher records `card_count` and `removed_ids` (the cards that were in the previous snapshot and are
confirmed deleted from the task store). A snapshot is incomplete when `card_count` is not the number of
cards it lists, when a card of its parent commit's snapshot is in neither `cards` nor `removed_ids`, or when
`removed_ids` holds an id that is not text, an id twice, an id still in `cards`, an id that was not in the
parent, or anything at all on a first commit. The parent's id is taken from the raw commit (`git cat-file
commit`), never from `rev-list`, which hides it in a shallow clone; a failed read is a failure, not a first
commit. A parent that exists must have a readable list whose `cards` is a non-empty list of objects with a
text `id`; anything else is incomplete. Only a data branch commit without a parent has nothing to compare
with, and that is not an error.

### Open branches

After T-0547 deletes the old ledger file, a branch that never changed it merges cleanly with develop. A
branch that did change it gets a modify/delete conflict: accept the deletion. See
`tools/board/ops/README.md`.

## Invariants

| # | Invariant | Checked by |
|---|---|---|
| 1 | `version` is `LEDGER_VERSION`, `generated_at` is a date, `cards` is a non-empty list | `approvalLedgerProblems`, run by the publisher before every publication and by CI on every read; `test/committedApprovalLedger.test.js` |
| 2 | Each entry has exactly the four `LEDGER_FIELDS`, with the right types | same |
| 3 | Ids are unique and sorted | same |
| 4 | `approved_by` and `approved_at` are both set or both null | same |
| 5 | `approved_by` is never one of the board's agent names | same |
| 6 | A date in the future counts as invalid, never as fresh | `test/approvalSnapshotSource.test.js`, `test/approvalCheck.test.js` |
| 7 | CI reads one snapshot per job, by commit SHA, never a file of the pull request | `test/approvalSnapshotSource.test.js` |
| 8 | The snapshot is complete against its parent | `test/approvalSnapshotSource.test.js`, and the workflow on the data branch |
| 9 | **Every entry matches the board** | **Nothing that runs on a diff.** The publisher makes it true when it runs |

A schema change must bump `LEDGER_VERSION`, which makes the publisher and CI refuse the old version until a
new snapshot is published. A new reader must add its row above, in the same pull request.

## Decision: no narrow route

A change to the snapshot code alone keeps running the full board suite.

- **Invariant 9 cannot be checked from the diff.** A forged but well-formed approval looks like a real one.
  Only a comparison with the live board can tell them apart.
- **There is little to save.** On the board host the suite took 16 seconds and eslint 3 (2026-12-25).

`ci-board` runs the full suite for every change under `tools/board/`, and `ci-approval-provenance-drift`
runs for every change to the drift check or to `ASSET_PROVENANCE.md`.

## Known gap

A person can add the approval requirement to a card later. `checkApproval` asks the board first, so it sees
that at once. While the board is unreachable it trusts the snapshot's "approval not required", and would miss a
requirement added since the last publication. This is deliberate: the alternative is to stop every card that
needs no approval whenever the board is down. Such an answer carries `verified: false`.

# board/approval-data

This branch is **generated**. It holds the board's approval snapshot, and nothing else is meant to
live here. Do not edit it by hand.

- `approval-ledger.json` is the approval ledger (`id`, `requires_approval`, `approved_by`,
  `approved_at` for every card), plus `card_count` and `removed_ids` (the cards that were in the
  previous snapshot and were confirmed deleted from the board's task store).
- Each publication is one new commit on top of the last. History is never rewritten, so every older
  snapshot can be read with `git show <commit>:approval-ledger.json`.
- `.github/workflows/verify-approval-snapshot.yml` runs on every push to this branch and checks the new snapshot.

The branch is written by `tools/board/ops/publishApprovalSnapshot.js` on the board host.

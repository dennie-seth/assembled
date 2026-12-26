# Frozen acceptance contract (T-0449)

**Author:** Claude (Opus 5)

Each run freezes the card's `## Acceptance` criteria at launch. Code: `tools/board/src/runner/acceptanceContract.js`.

- **Stored:** `tasks/.contracts/<taskId>/<runId>.json` — `versions[]` (version, hash, criteria text, frozenAt/By, title) and `amendments[]` (id `AM-xxxxxxxx`, `by`, `at`, `added`, `removed`, `status`). Criteria text is copied in, so a card rename or re-scope cannot orphan it.
- **Mid-run edits** never change the contract in force. At each attempt the orchestrator diffs the live card against it and records a `pending` amendment (idempotent per distinct edit; ordered by time then id, so concurrent amendments are deterministic).
- **Re-freeze (operator):** if the frozen criterion is wrong, run
  `node tools/board/scripts/refreezeContract.js <taskId> <runId> --by <name>` (`--show` to inspect). The latest pending amendment becomes version N+1; earlier versions and amendments stay, marked `adopted`.
- **Prompts:** implementer and reviewer get the current contract (`version N`, hash) plus pending amendments labelled "not in force"; the card body is shown without its Acceptance section and without accumulated `Validation:` / `Fix round` / `Blocked` / `Superseded` / `Amendment` sections, so prompt size does not grow with round count.
- **Verdict:** the reviewer must include `"contract_version": N`; the archived verdict entry is prefixed `[acceptance contract vN]`.
- **History preserved:** nothing is deleted. The full card body is unchanged in the store, verdicts live in `tasks/.verdicts/<id>.jsonl`, contract versions/amendments in the file above.
- **No acceptance at launch:** `freezeContract` returns `no-acceptance` and writes nothing; the existing acceptance preflight still refuses the card.

## Measured prompt size (card with N superseded Fix rounds, ~2.5 KB each, 3 criteria)

| rounds | previous prompt (chars) | concise prompt (chars) | ratio |
|---|---|---|---|
| 2 | 9612 | 4760 | 0.50 |
| 6 | 19764 | 4760 | 0.24 |
| 10 | 29917 | 4760 | 0.16 |
| 12 | 34995 | 4760 | 0.14 |

The concise prompt is constant in round count; the old one grew ~2.5 KB per round.

## Wiring evidence

`tools/board/test/runner/acceptanceContract.orchestrator.test.js` drives `RunOrchestrator._runAttempt` twice on one run with the card edited between attempts: the stored contract stays v1, the edit is a pending amendment (`by: card-edit`, with `at`), and the attempt-2 prompt shows v1 criteria plus the amendment.

Stored contract shape for a fresh run (v1, no amendments): `{schema:1, taskId, runId, versions:[{version:1, hash, criteria[], frozenAt, frozenBy:"board", title, source:"launch"}], amendments:[]}`.

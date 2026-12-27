# Frozen acceptance contract (T-0449)

**Author:** Claude (Opus 5)

Each run freezes the card's `## Acceptance` criteria at launch. Code: `tools/board/src/runner/acceptanceContract.js`.

- **Stored:** `tasks/.contracts/<taskId>/<runId>.json` — `versions[]` (version, hash, criteria text, frozenAt/By, title) and `amendments[]` (id `AM-xxxxxxxx`, `by`, `at`, `added`, `removed`, `status`). Criteria text is copied in, so a card rename or re-scope cannot orphan it.
- **Mid-run edits** never change the contract in force. At each attempt the orchestrator diffs the live card against it and records an amendment with its own id. `by` is the actor recorded on the `card_events` row of the card edit that produced the new Acceptance text (db store); if it cannot be found it says `unknown`. Amendments are kept in the order recorded.
- **Amendment status** (the version rule): `pending` (the card's current wording), `adopted` (an operator re-froze onto it), `superseded` (a later edit replaced it before adoption), `withdrawn` (the card went back to the frozen wording). Replaced or withdrawn wording is never `adopted`. A, B, C, B → the re-freeze adopts the last B (v2); A, B, A → nothing is adopted, the contract stays A, B is `withdrawn`. Older files with several `pending` amendments still load: the last is adopted, the others marked `superseded`.
- **Re-freeze (operator):** if the frozen criterion is wrong, run
  `node tools/board/scripts/refreezeContract.js <taskId> <runId> --by <name>` (`--show` to inspect). It adopts the pending amendment as version N+1; earlier versions and amendments stay. The run picks it up on its next attempt. The CLI reads only what the board has already recorded (at the last attempt); the module's `refreezeContract({ task })` records a live card first.
- **Prompts:** implementer and reviewer get the current contract (`version N`, hash) plus pending amendments labelled "not in force". The card body is shown without its Acceptance section and without the sections the board itself wrote (`## Validation: …` and `## Blocked (<timestamp>)`), so prompt size does not grow with round count. Hand-written sections (`## Amendment`, `## Fix round`, `## Round 2`, …) are current human instructions and stay in both prompts.
- **Verdict / version rule:** the reviewer must include `"contract_version": N`. A PASS reporting another version, or none, is changed to FAIL; the runner never fills a version in. The stored verdict carries `contractVersionReported` (a number, or `"not reported"`) and `contractVersionInForce`; archived entries are prefixed `[acceptance contract: reported vN | not reported, in force vM]`. A verdict downgraded by the cross-check keeps the reported version.
- **Lock:** freeze, record and re-freeze each read-change-write under `<contract>.json.lock` (created with O_EXCL, so it also excludes `refreezeContract.js` running as a separate process). Waiting is bounded (5 s); then the write fails with `ContractLockError` and the stored file is unchanged. A lock whose process is dead (or older than 60 s) is removed automatically. Each write uses its own uniquely named temporary file. **Operator:** if a lock error persists with no board or CLI running, delete the named `.lock` file.
- **Blocked state:** if the contract file cannot be written, read or parsed (or the lock cannot be taken), the card is moved to `blocked` with a `## Blocked` note naming the contract file, and no agent is started on the live Acceptance. **Operator:** fix or delete the named file (delete = the run re-freezes from the card on its next attempt, so check the Acceptance first), then re-run the card. A card with no Acceptance, and a runner without a tasks folder, behave as before.
- **History preserved:** nothing is deleted. The full card body is unchanged in the store, verdicts live in `tasks/.verdicts/<id>.jsonl`, contract versions/amendments in the file above.
- **No acceptance at launch:** `freezeContract` returns `no-acceptance` and writes nothing; the existing acceptance preflight still refuses the card.

## Measured prompt size (card with N board-written Blocked rounds, ~2.5 KB each, 3 criteria)

| rounds | previous prompt (chars) | concise prompt (chars) | ratio |
|---|---|---|---|
| 2 | 9612 | 4760 | 0.50 |
| 6 | 19764 | 4760 | 0.24 |
| 10 | 29917 | 4760 | 0.16 |
| 12 | 34995 | 4760 | 0.14 |

The concise prompt is constant in round count; the old one grew ~2.5 KB per round.

## Wiring evidence

`tools/board/test/runner/acceptanceContract.orchestrator.test.js` drives `RunOrchestrator._runAttempt` twice on one run with the card edited between attempts: the stored contract stays v1, the edit is a pending amendment (`by` the card editor, or `unknown`; with `at`), and the attempt-2 prompt shows v1 criteria plus the amendment.

Stored contract shape for a fresh run (v1, no amendments): `{schema:1, taskId, runId, versions:[{version:1, hash, criteria[], frozenAt, frozenBy:"board", title, source:"launch"}], amendments:[]}`.

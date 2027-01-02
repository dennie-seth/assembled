# Board Tool — Functional Invariants

> Scope: `tools/board` (the Kanban board that drives Claude Code agents against
> `tasks/*.md`), not the game design invariants in
> [`docs/design/08-invariants.md`](design/08-invariants.md).
>
> **Why this doc exists:** PR #120 fixed a card rendering both a red
> ("blocked") and a green ("ready") dependency dot at once. The existing
> ~1348-test suite did not catch it before it shipped. See
> [§0 Coverage-gap analysis](#0-coverage-gap-analysis-why-tests-missed-the-dual-dot-bug) for why, and the table
> below for the full sweep this triggered: every user-facing rule the board
> depends on, whether it's tested today, and what's left.
>
> **Headline finding in this PR: [PULL-1](#6-deploy-propagation-pull-on-done-pull-on-timer)**
> — the live board's *only* auto-deploy path (pull `origin/develop` when a
> card is marked done) silently went dead on the 2026-08-07 db-mode cutover,
> and nothing caught it. Fixed here, with a regression test that fails
> against the pre-fix code.
>
> Status legend: ✅ Covered · ⚠️ Partially covered · ❌ NOT covered

---

## 0. Coverage-gap analysis: why tests missed the dual-dot bug

Before the fix (commit `c3466e5`), the board computed two badges from two
functions that were each individually well unit-tested, but never tested
*together*:

- `computeUnblockedIds(tasks)` (green dot) — checked a card's **own**
  `depends_on`: are they all done/retired?
- `computeBlockerCounts(tasks)` (red stop-sign ⛔, "Blocks N tasks") — checked
  **other** cards' `depends_on` arrays for entries pointing at this card:
  downstream impact, unrelated to this card's own dependency state.

Both had thorough per-function unit tests (`board.test.js`) and thorough
per-badge rendering tests (`boardView.test.js`) — checking presence, absence,
accessible labels, edge cases like empty `depends_on`. What none of those
tests ever did was **construct a task graph where both conditions were true
for the same card at once** (own dependency done *and* listed as another
card's dependency — e.g. T-0045: depends on T-0044 [done], and T-0063 depends
on T-0045). That's not a rare edge case — it's the normal shape of the
middle of any dependency chain. No test ever rendered that shape and asserted
on how many status badges came out.

**The concrete coverage-shape gap:** every existing test was a per-function or
per-condition happy-path unit test (`computeUnblockedIds` in isolation,
`computeBlockerCounts` in isolation, one badge asserted present/absent at a
time). There was no **cross-condition / invariant test** — nothing that took
two independently-true conditions and asserted a property that must hold
*across* them (here: "exactly one status badge renders per card, ever").
Property/invariant-style assertions ("never both", "always exactly one",
"idempotent under X") structurally can't be caught by single-function unit tests,
no matter how many of them exist or how high the line-coverage number is —
they require a test built around the invariant itself, spanning whichever
functions/state happen to be involved. No amount of per-function unit tests,
however thorough, will find them.

PR #120's own fix already added the missing cross-condition tests for this
one case (`board.test.js`: "assigns every task exactly one of blocked/ready,
never both, never neither"; `boardView.test.js`: "never renders both the
blocked badge and the ready badge on the same card" + the direct T-0045
regression). This document generalizes that lesson: it enumerates every other
place in the board where a similar "two independently-correct pieces of state
combine into a user-visible guarantee" pattern exists, and states whether that
combination — not just its ingredients — is actually under test.

---

## 1. Dependency / status dots

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| DOT-1 | A card renders **exactly one** of the ready (🟢) / blocked (🔴) dependency badges — never both, never neither. | This is the PR #120 bug itself. Two badges at once reads as contradictory board state to the user. | ✅ Covered — `board.test.js` ("assigns every task exactly one of 'blocked' or 'ready'"), `boardView.test.js` ("never renders both... always renders exactly one", T-0045 regression). |
| DOT-2 | A card with no dependencies is always **ready**. | Pre-#120 regression: `computeUnblockedIds` explicitly excluded the empty-`depends_on` case, so a no-deps card showed *neither* badge. | ✅ Covered — `board.test.js` "marks a task with no dependencies as ready", `boardView.test.js` no-deps case. |
| DOT-3 | A dependency in status `done` **or** `retired` counts as satisfied. | Retired tasks are a legitimate terminal state (cut scope, superseded) and must not permanently block downstream cards. | ✅ Covered — `board.test.js` "marks a task ready when all its dependencies are retired" / "mix done and retired". |
| DOT-4 | A `depends_on` id that doesn't resolve to any known task counts as **unmet** (blocked), not silently ignored. | A dangling reference (typo, deleted card) must fail closed, not fail open into a false "ready". | ✅ Covered — `board.test.js` "marks a task blocked when a dependency id is missing". |
| DOT-5 | The downstream "Blocks N tasks" 🔗 badge is independent of DOT-1–4 and may co-occur with the **ready** badge. | This is the other half of the #120 root cause: a card can legitimately be both ready-to-run and something else depends on it. | ✅ Covered — `boardView.test.js` T-0045 regression (ready + 🔗 together, no ⛔ text). |
| DOT-6 | The 🔗 badge may also co-occur with the **blocked** badge (a blocked card that other cards also depend on). | Same independence claim as DOT-5, but the "blocked ⨯ blocked-by-others" combination was never actually exercised — DOT-5's regression test only covers the ready side. | ❌ **Not covered before this PR.** New test added (`boardView.test.js`). |
| DOT-7 | Dependency/blocker badges always reflect current cross-card state after any edit — a card's own dot AND every other card's 🔗 "blocks N" badge — without a manual refresh, whether the edit arrives as a WS `changed` event or via the local Save path. | Field report (2026-08-09): T-0096 appeared to still show a "blocks" mark after all its dependencies were removed. Investigation traced it to `render()` (`app.js`) always rebuilding the whole board from the live `tasks` array on every call — `computeBlockerCounts`/`computeDependencyStatus` (`board.js`) are recomputed fresh each time rather than cached, so a change to *any* card's `depends_on` updates *every* affected card's badges on the very next render. No stale-render bug was found; the actual T-0096 case was a genuine dangling reverse-reference (T-0095 still listed T-0096 in its own `depends_on`) — real data, correctly rendered. This invariant pins the "always correct after any edit" property down as a regression test so a future change (e.g. an optimization that re-renders only the edited card) can't silently reintroduce staleness. | ✅ Covered — `app.test.js` "createApp dependency badge propagation across cards" (WS event on the *other* card, local Save path, and the card's own dot). |

## 2. Card status lifecycle

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| LC-1 | The only valid card statuses are the 8 in `STATUSES` (`board.js`): `backlog, ready, in-progress, validation, review, done, blocked, retired`. `taskParser.js` rejects any other value when reading a card file. | A stray/typo'd status would silently vanish from every board column (nothing renders it) instead of erroring. | ✅ Covered — `taskParser.test.js` rejects invalid status; `board.test.js` groups by the fixed list. |
| LC-2 | Automated run transitions follow `RunnerLifecycle`'s explicit table: `ready→in-progress→validation→review`, with `fail`/`fail_validation` branches to `blocked`/back to `in-progress`, `in-progress→ready` only via `quiet_stop` (T-0485: an automatic run stopped between phases for quiet hours, not a failure), and `blocked→ready` only via `requeue`. Illegal transitions throw. | This is the state machine the orchestrator drives during a run; `review→done` is deliberately **not** in the table — no run can do that; the merge reconciler does it after the PR has merged, unless the card is gated and unapproved, or a person does. | ✅ Covered — dedicated `runner/lifecycle.test.js`. |
| LC-3 | A run failure (post-202, e.g. crashed worktree) moves the card to `blocked` and appends the error message to the card body (T-0165), rather than failing silently in a server log. | Without this, a dead run looks identical to "still running" from the board's perspective — the user has no signal to act on. | ✅ Covered — `httpApi.runFailure.test.js` (4 tests: 202 still returned, status→blocked, body has error text, WS broadcast fires). |
| LC-4 | Moving a card to `in-progress` (drag, detail-panel save, or the Run/Re-run button hitting `PATCH .../status`) is rejected with 409 if its own dependencies aren't all done/retired, or if its dependency graph has a cycle. | The one place a manual status edit is guarded — prevents starting work whose prerequisites don't exist yet. | ✅ Covered — `httpApi.test.js` "PATCH /api/tasks/:id dependency guard" (4 tests), plus `dependencyGuard.test.js` unit tests for the guard logic itself. |
| LC-5 | **The `POST /api/tasks/:id/run` endpoint (the actual Run/Re-run button target) does *not* re-run the dependency guard** — it only checks `RUNNABLE_STATUSES = {ready, review, blocked}`. A card sitting in `ready` with unmet `depends_on` (i.e. showing the 🔴 blocked dot) can still be started via Run. | This is a real gap, not just a missing test: LC-4's guard only fires on a *direct* `PATCH {status: "in-progress"}`. The Run button's route (`handleRunTask`) never calls `assertCanMoveToInProgress`, so the dependency dot and the Run affordance can disagree — the UI shows red, the button still works. Found while enumerating this list; a small, well-scoped fix using the exact same guard LC-4 already relies on. | ❌ **Was NOT covered, and the underlying behavior was wrong.** Fixed in this PR: `handleRunTask` now calls `assertCanMoveToInProgress` before starting a run, returning 409 with the same error shape as LC-4. New tests in `httpApi.test.js`. |
| LC-6 | Deleting a card is rejected (409) while it has an active run (`in-progress`/`validation`), both server-side (`handleDeleteTask`) and client-side (delete button disabled). | Prevents losing a card's history mid-run; two independent layers so a stale client can't bypass the server check. | ✅ Covered — server: inline in `httpApi.test.js`; client: `detailPanel.test.js` "disables the delete button for a task with an active run" (both statuses) + "enabled" counterpart. |
| LC-7 | A manual `PATCH` (edit title/body/agent/etc., or a status change other than →in-progress) on a card that currently has an **active orchestrator run** is not guarded — nothing stops a concurrent edit racing the run. | Unlike LC-6 (delete), there's no equivalent check in `handlePatchTask` for `orchestrator.isRunning(id)`. Whether this *should* be blocked (and for which fields) is a product decision, not a pure bug — flagging rather than fixing. | ❌ **Not covered — deferred.** No test added in this PR; see PR description. |

## 3. Card create / update

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| CR-1 | Card ids are unique and monotonically allocated (`IdAllocator`: max of persisted state, working-tree scan, and `git log --all` scan across every ref/branch). | Two cards with the same id would corrupt every id-keyed lookup (board state, WS events, dependency graphs). | ✅ Covered — `idAllocator.test.js`. ⚠️ Known gap (already documented, not new): the allocator only sees refs visible to its own git checkout, so two *separate clones* allocating concurrently can still collide — out of scope here. |
| CR-2 | Creating a card and receiving the server's WS `"added"` broadcast for that same card (which can arrive **before or after** the create POST resolves) never produces two cards in the client's task list or two rendered DOM cards (T-0170 / PR #117). | The classic optimistic-update-vs-realtime-echo race. Before #117's fix, the POST handler unconditionally appended, so a fast WS echo produced a duplicate until the next full refresh. | ✅ Covered — `app.test.js`: both orderings explicitly tested ("...arrives before the create POST resolves (race)" and "...arrives after"). |
| CR-3 | `PATCH` cannot change a card's `id`. | Id is the join key for dependencies, WS events, and file/DB storage; changing it out from under those would silently orphan references. | ✅ Covered — `httpApi.test.js` "returns 400 when the body tries to change the id" (or equivalent). |

## 4. WebSocket event application

`applyTaskEvent(tasks, event)` (`board.js`) is the single function every
realtime update — from the file watcher in fs mode, or direct broadcasts in
db mode — flows through before touching rendered state.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| WS-1 | A `"changed"` event replaces the existing task with matching id. | Basic update path. | ✅ Covered — `board.test.js`. |
| WS-2 | An `"added"` event for an id **not** currently in the list appends it. | Basic create path. | ✅ Covered — `board.test.js`. |
| WS-3 | A `"removed"` event filters the matching id out. | Basic delete path. | ✅ Covered — `board.test.js`. |
| WS-4 | `applyTaskEvent` never mutates its input array (returns a new array). | The app's render loop assumes `tasks` is only ever replaced by assignment, not mutated in place — a mutation would break change detection / re-render timing elsewhere. | ✅ Covered — `board.test.js` "does not mutate the input array". |
| WS-5 | An `"added"` event for an id that **already exists** in the list upserts (replaces) rather than appending a duplicate. | This is the server-side mirror of CR-2/T-0170: a duplicate or replayed `"added"` broadcast (e.g. two tabs, a reconnect replaying a backlog of events) must not double a card. The code already does this correctly (same index-based branch as `"changed"`) — but no test asserted it. | ❌ **Was NOT covered.** New test added. |
| WS-6 | Applying the same `"changed"` event twice in a row is idempotent — the second application is a no-op relative to the first. | Realtime transports can redeliver; idempotent apply is what makes at-least-once delivery safe. | ❌ **Was NOT covered.** New test added. |
| WS-7 | A `"removed"` event for an id that is **not** in the current list is a safe no-op (doesn't throw, list unchanged). | A remove can arrive after a local delete already removed it optimistically, or for a card this client never loaded (paginated/filtered view). Must not crash the render loop. | ❌ **Was NOT covered.** New test added. |
| WS-8 | An out-of-order `"changed"` for an id not yet in the list (i.e. its `"added"` hasn't arrived/applied yet) still lands the task, rather than being dropped. | `applyTaskEvent` doesn't distinguish `"added"` from `"changed"` once past the `type === "removed"` check — both fall through to the same "replace if present, else append" logic. That's what makes it order-tolerant, but nothing tested the out-of-order case directly. | ❌ **Was NOT covered.** New test added. |

## 5. Run gating

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| RUN-1 | A card can only be run (`POST .../run`) from `ready`, `review`, or `blocked` status. | Prevents starting a run on `backlog`/`done`/`retired`/already-`in-progress` cards. | ✅ Covered — `httpApi.test.js` (409 for `backlog`, `retired`; 202 for `ready`/`review`/`blocked`). |
| RUN-2 | A card already running cannot be run again concurrently. | Two orchestrator runs on the same card/worktree would race each other's git state. | ✅ Covered — `httpApi.test.js` "returns 409 when running a card that already has an active run". |
| RUN-3 | The Run affordance must reflect actual readiness: a card whose own dependencies are unmet (DOT-1 shows 🔴) cannot be started via Run, matching LC-4's guard on manual `PATCH →in-progress`. | Same rule as LC-5 above — listed here too since "Run gating" was called out as its own area. The client doesn't hide the Run button based on the dependency dot (`boardView.js`'s Run button is gated only on `task.status === "ready"`), so the server-side check is the only enforcement point. | ❌ **Was NOT covered, and the code violated it.** Fixed in this PR (see LC-5). |
| RUN-4 | Every automated card launch goes through the same guarded path as the Run button. `cardLaunch.js`'s `launchCardRun` is the single implementation of that path (runnable status, the `dispatch` sentinel, the already-running check, `assertCanMoveToInProgress`, then `orchestrator.runCard` with its acceptance/capability preflights); `POST .../run` and the auto-launch poller both call it. | RUN-3 above was a guard that existed on one entry point and not another. A second automated entry point (the poller) re-deriving those guards is the same failure waiting to recur -- so there is one function, not two agreeing implementations. | ✅ Covered — `cardLaunch.test.js` (each guard refuses with the endpoint's own status code; a card with an unmet dependency or a cycle never reaches `runCard`), `httpApi.test.js` (unchanged endpoint behaviour through the extracted path) and `autoLaunchPoller.test.js` ("does NOT start a card with an unmet dependency even if selection mistakenly offers it"). |
| RUN-5 | The auto-launch poller (`autoLaunchPoller.js`, `AUTO_LAUNCH_ENABLED`, **default OFF**; `AUTO_LAUNCH_INTERVAL_MS`, default 5 hours — one tick per Anthropic usage window) starts at most **one** card per tick, and only when: usage telemetry reports a utilization strictly below `AUTO_LAUNCH_USAGE_MAX`; `orchestrator.hasActiveRuns()` is false **and** no card sits at `in-progress`/`validation`; and the card's status is exactly `ready` with every `depends_on` at `done`/`retired`. Any uncertainty — unreadable telemetry, an unreadable store, a refused launch — skips the tick. | An unattended loop that starts real agent runs has to fail toward doing nothing. A skipped tick costs one interval; a wrongly-launched card burns usage, may collide with a live run, and can start work whose dependencies aren't resolved. The idle gate deliberately uses two independent signals because the in-process orchestrator alone cannot see a run stranded by a previous board process. | ✅ Covered — `autoLaunchPoller.test.js` (enabled/disabled, over-threshold skip, rejected-status skip, undetermined-usage skip, unreadable-telemetry skip, orchestrator-busy skip, in-progress/validation skip, unreadable-store skip, no-eligible skip, priority selection with numeric-id tie-break, one launch per tick, refusal is not routed around, start/stop wiring, tick-failure isolation), `usageWindow.test.js` (status→utilization mapping, elapsed-window reset, tail reads, malformed/zero-byte logs) and `boardServer.test.js` "auto-launch poller wiring" (construction, OFF by default, `close()` stops it, enabled-end-to-end tick skips on a fresh board). |
| RUN-6 | **Quiet hours (T-0485).** No automatic agent work starts, retries or continues between 00:00 and 10:00 Europe/Budapest (`BOARD_QUIET_HOURS`, default `00:00-10:00`, `off` disables, a malformed value falls back to the default and never to "no quiet hours"). `quietHours.js` is the single decision, using `Intl` with the Budapest zone (not a fixed offset, not the host zone). A custom window edge at a clock change resolves by one rule (T-0500): a **start** in the repeated October hour means its **first** occurrence, an **end** in it means its **second**; an edge (start or end) in the hour skipped in March means the moment the clock jumps (01:00Z). A window left empty by that (end not after start, such as `02:10-02:50` on the skipped-hour day) does not exist on that day, and windows that overlap or touch count as one period, so a reported end is a moment at which work may really resume. The runner and the auto-launch poller are built together by `boardServer.js`'s `buildRunnerAndLauncher` from one read of `BOARD_QUIET_HOURS`. (a) The auto-launch poller launches nothing and reads no usage data inside the window, and skips any card whose first attempt (its agent's implementer budget plus the reviewer budget, from `resolvePhaseTimeoutMs`) cannot end before the next quiet start; a card that never fits is never started automatically. (b) Before **every** phase of an automatically launched run, including a retry, the orchestrator checks that the phase budget ends strictly before the next quiet start (a budget ending exactly at the start does not fit: work ends before midnight, not at it); if not it stops between phases, keeps and pushes committed work, returns the card to `ready` with a note naming the reason and resume time, and records no FAIL, round or escalation. The stop is the `quiet_stop` transition in `lifecycle.js`. A merge-conflict phase that does not fit follows the existing "sync failed" path. Push and PR creation start no agent and still complete. (c) A run launched with the manual trigger (Run button) is exempt: never refused or stopped, one log line says it is running in quiet hours. Out of scope: stopping a phase already running, the systemd timers (the 01:00 vet-and-ready job stays). | The laptop is audible at night. The poller started 15 runs between 00:00 and 10:00 on 2026-12-27, and an evening run can otherwise retry for hours (phase budgets are 40/90/240 min). A gate on launch alone leaves the retry loop and later phases open. | ✅ Covered — `quietHours.test.js` (boundaries 23:59:59.999/00:00/09:59:59.999/10:00, both clock changes, `TZ=UTC` and `TZ=America/New_York` child processes, env parsing, poller skip/fit/never-fits/restart, retry and second-phase stop, manual exemption, trigger passed on by `cardLaunch.js`); `quietHoursClockChange.test.js` (repeated/skipped-hour edges, `TZ=UTC` and `TZ=America/New_York`); `quietHoursWiring.test.js` (a custom window reaches runner and launcher through `buildRunnerAndLauncher` with one read; a merge conflict, at 23:30 or at 00:30 local, that does not fit starts no agent, aborts the merge and follows "sync failed", the test waiting on the stand-in runner's start; `startBoardServer` itself hands one object to runner and launcher). |

## 6. Deploy propagation (pull-on-done, pull-on-timer)

This area is different in kind from §1–5: it's not about what renders on a
card, but about whether merged code on `origin/develop` ever reaches the
live board process at all. PULL-1 below was the headline finding of the PR
that introduced this section — a real, already-shipped regression, not just
a coverage gap discovered by enumeration.

PULL-1's Done-triggered pull has one structural gap of its own: it only
fires from a card's `PATCH .../status → done` handler, so a board sitting
idle — no card reaching Done — never re-checks `origin/develop` no matter
how long a merged PR has been sitting there (confirmed live: PR #210 sat
un-pulled for hours with no card completing after it merged). PULL-4 closes
that gap with a periodic timer that reuses the same `pullDevelop` +
`restartCoordinator` machinery on an interval instead of a card event. The
"no timer or other trigger" observation in PULL-1's own description below is
what PULL-4 changes going forward — see PULL-4 for the new mechanism.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| PULL-1 | Marking a card `done` triggers a pull of `origin/develop` into `repoRoot`, **independent of task-store mode** (fs or db). | This is the live board's *only* auto-deploy mechanism — there is no timer or other trigger (confirmed: `systemctl --user list-timers` on the live host shows only asset-sync/backup/integrity-check timers, nothing pull-related). `handlePatchTask` (`httpApi.js`) gated the pull with `taskStoreKind !== "db"`, reasoning that "card writes never touch git in db mode" — true, but irrelevant to this invariant: `repoRoot` is still a real, live checkout of `develop` in db mode (Phase 2 keeps `tasks/` git-tracked alongside the DB), and *other* merged PRs still need to reach it. When the live board was cut over to `BOARD_TASK_STORE=db` on 2026-08-07, this gate silently killed the only auto-deploy path — merged code stopped reaching the live tree with no error, no log line, nothing. First noticed 2026-08-08 when the user reported merged code wasn't showing up live. | ❌ **Was NOT covered, and shipped broken for a day.** Fixed in this PR: the `taskStoreKind !== "db"` condition is dropped from the gate. New regression tests in `httpApi.dbMode.test.js` (`PULL-1: ...`), confirmed failing against the pre-fix code before the fix landed. |
| PULL-2 | The pull never blocks or delays the PATCH response — it's fire-and-forget, and a failed pull (network down, no `develop` ref, merge conflict) still returns 200 with the card's updated status. | A flaky/offline git remote must not make marking a card done appear to fail. | ✅ Covered — `httpApi.done.test.js` "still returns 200 even when pullDevelop rejects". |
| PULL-3 | The pull itself is never gated on whether a card run is active, but a **service restart** triggered by the pull (`restartCoordinator.notifyPulled`) *is* deferred while `orchestrator.hasActiveRuns()` is true. | These are deliberately different gates on different risks. `pullDevelop` runs `git pull` against `repoRoot` only; a card's live run happens in its own `git worktree` (`gitOps.addWorktree`, on a `feature/T-XXXX` branch) — a separate working tree and HEAD that a pull into `repoRoot`'s `develop` checkout cannot touch or interrupt. What *would* interrupt a live run is restarting the board's Node process out from under the in-process `RunOrchestrator` — that's the actual risk, and it's the thing already deferred. Gating the pull itself on "no live run" (rather than just the restart) would be over-broad and would reintroduce a version of this same bug: a long-running card would indefinitely block *all* deploys, not just its own restart. | ✅ Covered — `httpApi.done.test.js` "restart-on-pull coordination" (fs mode, 4 tests) and the new `httpApi.dbMode.test.js` "PULL-1: defers the restart-on-pull coordinator... in db mode too" (confirms the same deferral holds in db mode, not just fs mode). |
| PULL-4 | Independent of any card event, `autoPullPoller.js` runs a periodic timer (`BOARD_AUTOPULL_INTERVAL_MS`, default 5 minutes; `BOARD_AUTOPULL` / an interval of `0` disables it) that fetches `origin/develop` and, only if it's actually ahead of `repoRoot`'s HEAD, runs the same `pullDevelop` + `restartCoordinator.notifyPulled` pair the Done path uses. Unlike PULL-3, a tick with an active card run is skipped **entirely** — no fetch, no pull, not just a deferred restart — and the next tick (or the run's own eventual idle notification) picks it back up. | This is the fix for the structural gap called out in this section's intro: PULL-1 only fires from a Done transition, so an idle board can sit arbitrarily far behind a merged `origin/develop` with nothing to trigger a catch-up. The timer is deliberately more conservative than PULL-3 about skipping ticks outright (rather than always pulling and only deferring the restart) because, unlike a card reaching Done, no external event is forcing this particular tick to happen right now — waiting for the next one is free. | ✅ Covered — `gitOps.test.js` (`isBehindOrigin`: up-to-date, origin-ahead, local-only-ahead, diverged) and `autoPullPoller.test.js` (pulls+restarts when behind+idle, skips the entire tick when a run is live, no-ops when already up to date, respects `enabled`/`intervalMs: 0`, start/stop interval wiring, tick-failure isolation) plus `boardServer.test.js` "auto-pull poller wiring" (construction, `close()` stops it, env-disabled end-to-end). |

## 7. Detail panel live-update safety

`renderDetailPanel` (`detailPanel.js`) is called on every render tick,
including the ones triggered by a board-socket `"changed"`/`"added"` event for
*any* card while the detail panel happens to be open on the still-selected
one (`app.js`'s `handleSocketMessage` → `render()` → `renderDetailPanel` for
whichever task is currently selected). It unconditionally tears the panel
down (`root.replaceChildren()`) and rebuilds every field from `task`.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| DP-1 | An unsaved, in-progress edit to any detail-panel field (title, priority, status, agent, phase, dependencies, body, or an in-progress comment draft) survives a live re-render of the same still-open card, and is only discarded by clicking Save or closing/switching cards. | Reported live (T-0151): "when I'm trying to add a dependency and scroll down to save the task, the dependency gets removed before I even have a chance to save it." A card under active agent work (`in-progress`/`validation`) re-broadcasts `"changed"` (e.g. its `attempts` counter) often enough to land in that exact scroll-to-Save window. An earlier fix (T-0137) covered this only for whichever single field currently has DOM focus (comment/title/body/attachment inputs tagged `data-detail-field`); it explicitly left the priority/status/agent `<select>`s and the deps picker (a compound `<select>`-plus-chips widget, not a plain input) unprotected, and even for the fields it did cover, an edit was lost the moment focus moved to another field before the next re-render (e.g. typing a title, then clicking into the deps picker) — the mechanism keyed off `document.activeElement`, not "has this field been edited". | ❌ **Was NOT covered, and the code was wrong.** Fixed in this PR: `captureDirtyFields` diffs each field's live DOM value against the task object the panel was last built from, and carries forward only the fields that drifted. New tests in `detailPanel.test.js` ("unsaved edits survive live re-renders (T-0151)": deps add/remove, priority/status/agent/phase, title surviving a focus change, dirty state cleared after Save, no bleed-over to a different card) plus two `app.test.js` socket-level integration tests exercising the real `handleSocketMessage` path, all confirmed failing against the pre-fix code before the fix landed. |
| DP-2 | A live re-render that does *not* touch a field the user hasn't edited still applies the server's latest value for that field (e.g. another user's comment appearing, or an unrelated field changing elsewhere). | The fix for DP-1 must not regress into "live updates never reach an open card" — that would hide real information (another reviewer's status change, a new comment) behind a stale local view. | ✅ Covered — same `detailPanel.test.js` describe block, "still applies a legitimate incoming change to a field the user did not touch"; also the pre-existing "keeps the detail panel in sync when the selected task changes over the socket" (`app.test.js`) and the T-0137 comment-list tests. |

## 8. Worktree artifact preservation

`git worktree remove --force` — which the runner issues on every reclaim
(`gitOps.js`'s `reclaimOrDetectExisting`) and on every teardown
(`removeWorktree`, called by the orchestrator on a PASS and on a cancel) —
deletes the *entire* worktree directory, untracked and gitignored files
included. Anything a run generated but never committed was therefore destroyed
on the next run. T-0248 lost ~86 minutes of GPU LoRA training to this: its
per-epoch sd-scripts `--save_state` checkpoints under `assets/final/lora/` were
wiped by the reclaim, so the re-run's `find_resume_state` found nothing to
resume from and retrained from step 0.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| WT-1 | A card's allowlisted untracked/ignored artifacts are captured **before** every `git worktree remove --force` and restored **after** the fresh `git worktree add`, so a re-run finds its previous run's checkpoints in place and can resume. | This is the T-0248 bug itself. Resumable work (training state, generated GPU output) is expensive to recompute — hours, not seconds — and nothing about the worktree lifecycle needed it destroyed. | ✅ Covered — `gitOps.test.js` §"untracked artifacts survive the worktree reset" (re-run finds the checkpoints; the `removeWorktree` PASS/cancel door too), `artifactPreservation.test.js` (`preserveArtifacts`/`restoreArtifacts` round-trip). |
| WT-2 | The fresh checkout's **tracked** files always win: a preserved path that git tracks in the new tree is never restored over it, and is left in the cache rather than deleted. | Restoring a stale on-disk copy over a file git just materialized from the branch would silently shadow committed source — a much worse failure than losing a checkpoint. Leaving it cached means the decision not to restore never destroys data either. | ✅ Covered — `gitOps.test.js` "never overwrites a tracked file in the fresh checkout with a preserved stale copy" (with an untracked sibling still restored), `artifactPreservation.test.js` tracked-wins + `skippedTracked` cases. |
| WT-3 | Preservation is scoped to an **allowlist** of artifact paths (`assets/final/lora`, `assets/src/lora/refs`, `assets/out`, plus anything added via `BOARD_PRESERVED_ARTIFACT_PATHS`), never "everything untracked". | A worktree's non-tracked set is dominated by `__pycache__/`, `.pytest_cache/`, build output, `.venv/` and the `tools/board/node_modules` symlink. Those are expensive to move and *harmful* to restore into a fresh checkout — the same stale-shadows-fresh failure as WT-2, one level below git's visibility. | ✅ Covered — `gitOps.test.js` "does not carry across untracked files outside the artifact allowlist", `artifactPreservation.test.js` (`listPreservableFiles` collects only allowlisted paths; never lists a tracked file). |
| WT-4 | A fresh card — no prior worktree, or a worktree holding no allowlisted artifacts — is a clean no-op: no cache directory is created and worktree creation is unchanged. | The overwhelming majority of cards generate nothing worth preserving. The mechanism must be invisible to them, including leaving no empty directories behind for the reaper or the integrity checker to puzzle over. | ✅ Covered — `gitOps.test.js` "leaves a fresh card with no prior worktree completely unaffected", `artifactPreservation.test.js` (absent worktree, and a worktree with no allowlisted artifacts). |
| WT-5 | The cache cannot grow without bound: it is purged for a card that reaches `done`/`retired`, each capture replaces that card's previous snapshot rather than accumulating, and an LRU bound caps how many cards' caches can coexist. A capture that finds *nothing* leaves an existing cache untouched. | Checkpoint sets run to gigabytes; an unbounded cache would quietly fill the disk the board and the GPU pipeline share. The "empty capture never clears" rule is the counterpart safety property: a reclaim that moved artifacts out and then crashed must not have its cache wiped by the next run's empty capture — that would destroy exactly what this exists to save. | ✅ Covered — `httpApi.artifactCache.test.js` (purge on `done`/`retired`, kept for in-flight statuses, other cards untouched), `artifactPreservation.test.js` (`pruneArtifactCache` LRU, one-generation replacement, empty-capture-keeps-existing-cache). |

## 9. Character-generation quality reference (asset pipeline)

Unlike §§1–8, this section is not about the board tool — it pins a standing rule about the
**asset pipeline's** character-generation outputs, recorded here because this file is where
this project keeps machine-checkable invariants. Its permanent home is
`docs/design/13-asset-pipeline.md` §3.5 / HANDOFF §24, which is a design-pass edit deferred by
DL-22, DL-24 and DL-25 — noted so the duplication is deliberate and temporary, not a fork.

Source: **DL-25** (`docs/decision-log.md`), the round-2 character decision, recording
@DennieSeth's standing guidance: *"Arm-C benchmark will never probably be beaten, but we should
always verify against it."*

| ID | Invariant | Why | Coverage |
|----|-----------|-----|----------|
| CHR-1 | Every character-generation output records **both** its own frame-delta range **and** its comparison against the Arm-C benchmark (0.072–0.112) in its committed provenance sidecar — `frame_delta_range`, `beats_arm_c_benchmark` and the `arm_c_benchmark` bounds it was compared against. The comparison is **recorded, not deciding**. | The benchmark's value is diagnostic, not gating. Arm C (T-0230, deterministic seeded script) is the tightest frame-delta this pipeline has ever produced, and a generative sheet drifting far from the winner's ~0.16 is a signal something broke — but only if the number is on every sheet. DL-25 chose §24-e (0.1576–0.1816) knowing it does **not** beat the benchmark; the number is kept as a permanent quality reference precisely because it is no longer a pass/fail bar and would otherwise quietly stop being written. | ✅ **Enforced in code (T-0258).** `ARM_C_BENCHMARK = (0.072, 0.112)` now lives in exactly one place, `tools/comfy-client/src/comfy_client/provenance_sidecar.py`, imported everywhere it's needed (`gen_pose_authority_idle_T0249.py` and `gen_hybrid_idle_T0252.py` import it directly; `gen_chained_idle_T0250.py` re-exports `pose_authority.ARM_C_BENCHMARK` as before) — a grep-based test (`tools/asset-gate/tests/test_arm_c_benchmark_constant_T0258.py`, deliberately homed in `tools/asset-gate` rather than alongside the generators it greps in `assets/src/character/` because that package has no CI job of its own — `ci-asset-gate.yml`'s `lint-test` job already runs `pytest -q` on every PR touching `assets/**`) fails CI if the literal is ever copy-pasted again. The same module's `apply_arm_c_benchmark_fields(record, ratios)` is the single write helper that derives and owns `frame_delta_range`/`arm_c_benchmark`/`beats_arm_c_benchmark` (a caller cannot supply its own value for any of the three); all three generators' per-generator computation of these fields is replaced by calls to it. `asset_gate.character.check_character_arm_c_provenance` / `sweep_character_arm_c_provenance` is the read-side gate (mirrors `asset_gate.generator`'s shape), wired into CI as the `character-arm-c-sweep` job, scoped to the `character` asset class only (props/tiles/concept/entity sheets never fail it) and never failing on `beats_arm_c_benchmark: false` (CHR-2). The 15 sidecars that predate CHR-1 are **not backfilled** (a frame-delta that was never measured must not be invented) — they're listed in `tools/asset-gate/src/asset_gate/character_arm_c_baseline.txt`, the same baseline-exemption idiom `generator_baseline.txt`/`provenance_baseline.txt`/`transparency_baseline.txt` already use, and that list is expected to **shrink to zero** as each sheet is regenerated or genuinely backfilled by a dedicated follow-up card, never by adding a new exemption. |
| CHR-2 | Arm C (T-0230) is retained permanently as the **shipping fallback** and quality reference: its script, committed sheet (`assets/final/character/player_idle_sheet_arm_c_T0230.png`) and gate results stay committed and passing, and are never regressed by a generative arm's work. It is **not** a gate the chosen generative approach must clear. | DL-23 retained Arm C as benchmark *and* fallback when it created round 2; DL-25 kept that standing after choosing §24-e on authorship grounds. The fallback only works if it stays green — and stating "not a gate" explicitly prevents the opposite failure, where a future run reads CHR-1's recorded comparison as a bar and rejects a sheet the project has already accepted. | ✅ Held — Arm C's sheet, provenance, generator and `tests/test_player_idle_arm_c_gate.py` are committed on `develop` and unmodified by any round-2 card (T-0249/T-0250/T-0251/T-0252 add files; none touch Arm C's). Not enforced by a dedicated test — it is a "do not delete/regress" property, covered in practice by Arm C's own gate test staying in CI. |
## 10. Human direction approval

Some cards do not produce *code*, they produce a **direction**: concept art, a
style sheet, a reference the rest of a track is then generated against. Such a
card is not finished when the artifact exists — it is finished when a human has
looked at the artifact and said yes. Before PR #288 the board had no way to say
that. A reviewer PASS settled every card into `review`
(`runOrchestrator._handlePass`), and the `review → done` flip was one unlabelled
drag that recorded nothing about *why* it happened. Since
[`dependencyGuard`](../tools/board/src/lib/dependencyGuard.js) counts `done` (and
`retired`) as a satisfied dependency, that flip — made for any reason, including
"the artifact looks produced" — released every downstream card.

**The incident.** T-0239 produced a *synthetic* Signal Tower props concept sheet
(labelled silhouettes composited by `_composite_props_v2.py` over an SDXL
background — drawn by script, not generated geometry). It reached `review` on a
reviewer PASS at 11:15 on 2026-08-29 and was `done` at 11:19. T-0243 duly
unblocked and generated `archive_shelving_v1` against a reference no human had
approved; the room card later caught it and reverted, but only because DL-5
happened to be checked downstream. Nothing in the board was wrong by its own
rules. Approval simply was not modelled anywhere — not as a field, not as a
state, not as a recorded act.

**The fix, in one line:** production parks at `review`; approval moves to `done`.
`dependencyGuard` is deliberately **unchanged** — it is already exactly the right
rule. What changed is *who* may write `done` on a gated card, and that the act is
recorded.

The signal is an explicit field, `requires_approval: true`, not a body-prose
marker. Body detection was considered and rejected: which cards are gated has to
be answerable without parsing English, and a card whose prose merely *mentions*
approval must not become un-completable by accident. The record of the verdict is
the pair `approved_by` / `approved_at`, written **only** by the server's own
approval paths — never accepted from a request body, never writable by a planner
run.

**How a human approves** (either is enough, both are recorded):

- **Comment** `APPROVED` (or `/approve`) on the parked card — the marker must be
  the *first non-empty line*, case-insensitive, with any explanation below it.
  This is the preferred route: it is an explicit, logged, attributed act, and the
  reasoning ends up on the card next to the verdict.
- **Drag the card to Done** in the board UI — the existing gesture, now stamped
  with who made it.

**On enforcement strength.** The actor check is a **guardrail, not a sandbox** —
the same stance [`agentCurlPolicy.js`](../tools/board/src/lib/agentCurlPolicy.js)
documents for itself. Three layers, in descending order of load-bearing-ness:
(1) no agent holds an unscoped HTTP grant at all — only `assets`/`audio` get
`agentCurl.js`, whose policy already refuses every mutating board route except
attachment upload; (2) `assertRunnerMayApply`, wired into the orchestrator's
single write chokepoint, makes it *impossible* for any automated run path to
complete an unapproved gated card, whatever an agent talks it into; (3) the
`X-Board-Actor` header and the reserved-identity list, which catch a future agent
that gains comment or PATCH rights.

**Joint decision by Claude and Codex.** @DennieSeth, 27 December 2026 (message
`cmsg_01Wx96Cg8x3mQW7Qe2bbyWvBHcF6a4PqwHzf5KSszLawmk`), asked to remove the
approval requirement and leave decisions to Claude and Codex. On a gated card
that is **not** art direction, the gate may be removed this way:

1. The work is finished, and its PR has passed review as usual.
2. Claude and Codex each write a decision naming the card, the PR number and the
   full head SHA, and saying whether they agree. Neither may be the session that
   did the work. Both decisions are kept and attached to the card. **If either
   disagrees, the flag stays.**
3. Claude posts one comment on the card that names both decisions, the PR number
   and the full head SHA, links the message above, and says that @DennieSeth did
   not approve the card personally.
4. Just before clearing, Claude checks that both decisions agree and that the
   PR's head is still that SHA. Claude then clears `requires_approval` under its
   own name. `approved_by` stays empty.
5. The card completes only when its PR has merged into `develop`, which the board
   records itself. Nobody moves it to `done` or `retired` by hand. The code checks
   that the PR is merged, and that its head branch is the card's when both are
   recorded, but not that its target is `develop`: that part is held by this rule.
6. If the head changes after step 4 and before the merge, including by a merge of
   `develop` into the branch, the flag goes back on at once with a comment saying
   why. Steps 2 to 4 are then repeated for the new head.

Art direction stays with @DennieSeth. That includes T-0278, T-0279, T-0280 and
T-0483. Claude and Codex may not stand in for @DennieSeth on it, together or alone, and
neither may approve any gated card alone.

This guards against mistakes. It does not prove who wrote an approval: the board
has no login, a session can send any name, and once the flag is off the board does
not check the two decisions, the head or the PR before a direct move to `done`.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| AP-1 | A card carries an explicit `requires_approval` boolean. It defaults to `false` everywhere (parser, both stores, create endpoint), so every pre-existing card behaves exactly as it did before. The record fields `approved_by`/`approved_at` default to `null` and are part of the schema in both fs and db mode (migration `0003_add_approval_gate.sql`). | An implicit signal (body prose, `deliverable_type`, agent name) would make "is this card gated?" a guess. It has to be a fact a human sets and a machine reads. Defaulting to off is what makes this change safe to deploy against 200 live cards. | ✅ Covered — `taskParser.test.js` (round-trip, validation), `taskStoreContract.js` (both stores, identical shape), `dbMigrate.test.js`, `httpApi.approval.test.js` §AP-1. |
| AP-2 | A reviewer **PASS** on a gated card settles it in `review` — the parked state — and posts a `PARKED FOR HUMAN APPROVAL` comment naming both exits (approve → Done or `APPROVED`; reject → comment the changes and re-run). Branch, commit and PR are recorded exactly as on any other PASS. | `review` is already where a PASS lands, so the status alone cannot distinguish "parked on a human verdict" from "waiting on a PR merge". The comment is that distinction, and it means a human never has to know the ritual in advance. Keeping the PASS metadata intact means approving later needs no re-run. | ✅ Covered — `runOrchestrator.approval.test.js` §AP-2 (parked + metadata, comment content, notice is not itself a marker, ungated card unaffected, no re-post once approved). |
| AP-2b | No automated write can move a gated, unapproved card to `done`. `assertRunnerMayApply` is called from `RunOrchestrator._updateAndBroadcast`, the single chokepoint every orchestrator write passes through. | Today no run path writes `done` at all, so this never fires — which is exactly why it belongs at the chokepoint rather than at a call site. A future run path, a reviewer shortcut, or an auto-complete added in good faith inherits the guard instead of having to remember it. | ✅ Covered — `runOrchestrator.approval.test.js` §AP-2b (refuses on a gated card; allows once approved; allows on an ungated card), `approvalGate.test.js` (`assertRunnerMayApply` unit cases). |
| AP-3 | A **human** `PATCH {status: "done"}` on a gated card is the approval: it succeeds and stamps `approved_by`/`approved_at` in the same write as the status. A non-gated card's `review → done` flip is untouched and records nothing. | The drag-to-Done gesture already exists and is already a human act; forcing a separate "approve" step first would be ceremony. Stamping it in the same write means a card can never be `done` with no recorded approver. | ✅ Covered — `httpApi.approval.test.js` §AP-3. |
| AP-4 | A **human** comment whose first non-empty line is exactly `APPROVED` or `/approve` (case-insensitive) on a **parked** gated card flips it to `done`, stamps the record, and logs an `APPROVAL RECORDED` confirmation. The marker does nothing on an ungated card, a card that is not parked, or an already-approved card. | Dennie's own framing: "some way to record my approval on review, like a comment". A comment is explicit, attributed and logged, and it carries the reasoning next to the verdict. The "first line, exactly" rule is what keeps *discussion* of approval ("not approved yet", "the sheet says APPROVED in the corner") from acting as one. The not-parked exclusion stops an `APPROVED` from silently completing a card out from under its own live run. | ✅ Covered — `httpApi.approval.test.js` §AP-4 (9 cases incl. every negative), `approvalGate.test.js` §isApprovalMarker. |
| AP-5 | **A working agent can never approve.** An agent-stamped request (`X-Board-Actor: agent`, which `agentCurl.js` sets on everything it forwards) is refused with 409 on `PATCH →done` and on any attempt to clear `requires_approval`, and its `APPROVED` comment is stored as an ordinary comment with no effect. A comment authored under a reserved agent identity (`assembled-board`, `reviewer`, an agent name…) never approves either, whatever the request header says: since T-0563 a posted comment that states such an author is refused with 409. Nobody — human or agent — may write `approved_by`/`approved_at` directly; that is a 400. **Nameless callers (T-0495).** A request with no usable `X-Board-Actor` — header missing, blank, or the literal `unknown` — is treated as nobody, not as the owner. On a gated, unapproved card it is refused with 409 moving the card to `done` or `retired`, and its `APPROVED`/`/approve` comment (even one stating an author) is stored as an ordinary comment. On a gated card it is also refused with 409 clearing `requires_approval`. A known agent is refused with 409 moving a gated, unapproved card to `retired` as well (`retired` satisfies dependents exactly as `done` does). One request that clears the flag *and* moves the card to `done`/`retired` is refused whole with 409 for every caller, `board-ui` included. The refusal names the missing header and how to send it. The owner's page (`board-ui`) is unchanged: `done` and `APPROVED` approve and record the configured owner; `retired` and clearing the flag, each in its own request, work and record no approval. A gated card that is already approved can still be retired. **This guards against mistakes; it does not prove who sent a request** — anyone can type any name into a header. | This is the whole point: an agent marking its own work approved is exactly the failure the gate exists to prevent, and removing the gate is the same act as approving through it. The author check is independent of the actor check because the board writes its own comments in-process (the parked notice itself contains the word "APPROVE"). | ✅ Covered — `httpApi.approval.test.js` §AP-5 (6 cases), `agentCurlGrant.test.js` ("stamps `X-Board-Actor: agent`", asserted against a real listening server), `approvalGate.test.js` §actor identity, `httpApi.namelessApproval.test.js` (nameless, retired and both-at-once cases). |
| AP-6 | While a gated card is parked, its dependents stay blocked; the approval — by either route — unblocks them. Nothing in `dependencyGuard` changed. | This is the invariant the whole mechanism exists to produce, and the one T-0239/T-0243 violated. Asserting it end-to-end (rather than trusting that `done` implies unblocked) is what makes the two halves provably connected. | ✅ Covered — `httpApi.approval.test.js` §AP-6 (dependent blocked while parked and unblocked after, for both approval routes; still blocked after an agent tries both). |
| AP-7 | A planner run may **add** `requires_approval` to a card — flagging a direction card is spec work — but may never write, alter or erase an approval record, and may never **remove** the gate from an existing card (`requires_approval` going true → false, or the field deleted from a card that had it — T-0495; removing the gate is the same act as approving through it). Adding it to a new or existing open card stays allowed (T-0564: not to a `done` or `retired` one, and a new card may bring no approval record), and so do edits to a gated card's other fields. Like AP-5 this guards against mistakes and does not prove who made the change. Enforced twice: `checkPlannerDiffGuard` fails the run in fs mode, and `plannerFileView`'s `MUTABLE_FIELDS` allowlist (whose `diffPlannerFileView` runs that same guard) fails it in db mode. | The planner is the one agent that legitimately rewrites card frontmatter wholesale, so it is the one agent that could forge an approval as a side effect of ordinary work. Treated exactly like the existing "planner never touches status" rule. | ✅ Covered — `plannerDiffGuard.test.js` (forge, erase, and the legitimate add), `plannerFileView.test.js` (db-mode add applied, db-mode forge rejected, db-mode gate removal rejected with nothing written). |
| AP-8 | An approval-by-comment fires the same terminal-status side effects a drag to Done does — artifact-cache purge and the `origin/develop` deploy pull. | Two routes to `done` that do *different* amounts of follow-through is precisely the shape of divergence that produced PULL-1, where one mode silently stopped deploying. Both routes now go through one `applyTerminalStatusEffects`. | ✅ Covered — `httpApi.approval.test.js` ("triggers the same deploy pull…", and not for an ordinary comment). |
| AP-9 | Cards already `done` before this gate existed are **not** retroactively re-parked. | A migration that reopened settled cards would rewrite history the board has already acted on, and would unblock/reblock downstream work with no human in the loop. The one card this actually matters for (T-0239's synthetic sheet) was already superseded by T-0257 through the normal card flow, which is the right mechanism: a new card carrying the gate, not a retro-edit of an old one. | ✅ By construction — the migration defaults every existing row to `requires_approval = 0`; no code path re-parks a `done` card. |
| AP-10 | A card's approval verdict has exactly one authoritative *read* path: `approvalVerdict(task)` in `approvalGate.js`, exposed as `GET /api/tasks/:id/approval`. It resolves `requires_approval`/`approved_by`/`approved_at` off the board record only. It is a pure read with no path to set `approved_by`/`approved_at` — it can forward an existing human stamp, never mint one. `ASSET_PROVENANCE.md`'s prose is a second, existing consumer of that same verdict (the `assets` package's own pytest gates check it directly, offline, outside board reach) — it is kept truthful by a write-through (`approvalProvenanceSync.js`'s `refreshApprovalProvenanceFile`) that forwards the same already-recorded human stamp into the one row `findApprovalDrift` flags as stale, and never mints an approval either. | T-0257 was approved on the board 2026-08-30 while `ASSET_PROVENANCE.md`'s row for its concept sheet still read "Not yet approved" — a second, hand-maintained mirror of the same verdict that nothing kept in sync, blocking T-0243/T-0244/T-0245/T-0246 for days on a decision already made (PR #307 fixed that one row by hand; `docs/decision-log.md` DL-27 records the class fix, the Option A vs Option B trade, and the run-4 addendum explaining why a narrow write-through was added on top of Option A). | ✅ Covered — `approvalGate.test.js` (`approvalVerdict`, incl. the T-0257/T-0243 drift scenario reproduced and resolved), `httpApi.approval.test.js` §AP-10 (end-to-end over the real endpoint, incl. the 404 and agent-cannot-approve cases), `approvalProvenanceSync.test.js` + `httpApi.approvalProvenanceNotice.test.js` (write-through, incl. the exact stale-row scenario, both approval routes, and the never-mints-an-approval guard). |

**The general pattern for art-direction cards.** A card is an *art-direction
card* if its real deliverable is one of these:

- a direction that other work is made from: concept art, a style or palette
  sheet, a reference sheet or set, or a chosen visual or audio direction;
- a finished asset set that a person must check against its approved concept.

These are the two human gates in `docs/design/13-asset-pipeline.md`, and
@DennieSeth holds both. Every new card of the first kind sets
`requires_approval: true` at authoring time. A card of the second kind carries
the flag only if it already asks for it or @DennieSeth wants it. No other new
card sets it.

**Known gap:** no rule flags finished asset sets, so without the flag such a card
completes when its PR merges, although `docs/design/13-asset-pipeline.md` says a
person accepts every set. Whether to close this is @DennieSeth's choice.

The card's Acceptance must describe *producing and parking* —
never "get it approved", which is not a criterion an agent can satisfy and is
what made T-0233 unsatisfiable across five attempts. T-0257 (the real Signal
Tower prop concept sheet gating T-0243–T-0246) is the first card to carry it.

**The second record (T-0286, DL-27).** AP-1..AP-9 above cover the board's own
state faithfully, but say nothing about *other* readers of a card's approval
verdict. `ASSET_PROVENANCE.md` keeps a prose note per curated asset, and
until AP-10 nothing kept it in sync with the board — see AP-10 above for the
incident and the fix. `ASSET_PROVENANCE.md`'s note stays human-readable
documentation for a reader with no board access, but it **is** consulted for
the verdict by at least one real, existing, mechanical gate: each of
`assets/src/concept/tests/test_{power_substation,equipment_floor,antenna_shaft}_room_manifest.py`
defines `test_t0257_concept_sheet_is_approved()`, a plain pytest assertion
that does `"APPROVED" in row` against the file on disk. An earlier draft of
this line claimed the opposite ("not consulted for the verdict"); that was
wrong, and is corrected here (`docs/decision-log.md` DL-27's run-4 addendum
has the full account). No existing row is retroactively rewritten by any of
this — only a row `findApprovalDrift` flags as `stale-unapproved-claim` for a
card the board has since approved is ever touched, and only the matched
stale phrase within it.

**AP-10's mechanical backstop, and the instruction edit still owed.**
`findApprovalDrift` (`tools/board/src/lib/approvalProvenanceDrift.js`) plus
`ci-approval-provenance-drift.yml` cross-check every provenance row naming a
card against that card's real `approvalVerdict` on every PR touching
`ASSET_PROVENANCE.md` or `tasks/**` — a code-only, git-diff-level catch for
exactly the T-0257/T-0243 drift shape, independent of any agent's own tool
grants. The live board process goes one step further:
`approvalProvenanceSync.js`'s `refreshApprovalProvenanceFile`, wired into
both of `httpApi.js`'s approval write paths, rewrites the specific stale row
the moment a human's AP-3/AP-4 gesture stamps an approval — forwarding only
the `approved_by`/`approved_at` that gesture just wrote, never minting one —
which is what makes the three pytest gates above self-heal without their own
code changing. What did **not** land in this pass: instructing the `assets`
agent itself (`.claude/rules/assets.md`) to resolve approval from
`GET /api/tasks/:id/approval` rather than from `ASSET_PROVENANCE.md`'s prose
*before it generates* — the write-through above fixes the existing mechanical
gates, but does not stop an agent from reading stale prose in the moment
before an approval lands. Editing anything under `.claude/**` was refused at
the session level while T-0286 was in progress; see
`docs/T-0286-claude-instruction-edit-blocked-attempt-log.md` for the exact
refusals and the exact text to apply once a session with `.claude/**` write
access is available. Still open: on 31 December 2026 neither
`.claude/rules/assets.md` nor `.claude/agents/assets.md` names that route.

## 11. Unsatisfiable acceptance criteria (T-0300)

`docs/reviews/2026-09-03-run-lifecycle-state-management.md` §4.0b named a distinct failure class:
a card's own `## Acceptance` criterion demands evidence no agent in this repo can ever gather. Every
retry reproduces the identical failure signature, and the no-progress guard (§23-a) then correctly
— but expensively — aborts the run. The guard is not the bug; the criterion was unsatisfiable from
the moment the card was written. Confirmed on six real cards: T-0222/T-0258/T-0288 (PR-open/CI-green
circularity — push and PR-open happen only inside the orchestrator's own PASS handler, so requiring
either beforehand is always a deadlock), T-0233 (a named human's approval — the same circularity §10
above already covers for `requires_approval` cards specifically), T-0288 again (a real-browser
observation with no browser driver at the time), T-0290 (`systemctl`/`journalctl` evidence with no
matching grant, and unsafe to gather even with one — see `tools/board/DEPLOY.md`), and T-0273 (a hard
"both external reference sources must succeed" bar against upstream services that rate-limit
independently).

**The fix is a card-authoring convention, not a runner change.** Full write-up:
`docs/card-authoring-agent-satisfiability.md`. In one line: every acceptance criterion is exactly
one of (1) the agent has the capability — require it and name the tool, (2) the capability can
reasonably be added — add it, then require it, or (3) neither — it becomes a
`## Human verification (NOT an agent criterion — does not gate PASS)` step, never a PASS-gating
criterion.

`tools/board/src/runner/impossibleAcceptancePreflight.js` is the mechanical, **warn-only**
backstop, run in `runOrchestrator.js` alongside `acceptancePreflight.js` (T-0186) and
`capabilityPreflight.js` (T-0225), before the implementer is spawned. Unlike those two, it never
calls `_blocked` — a false positive over freeform English must never stop a legitimate card from
running. It flags human-observation-only phrasing, a named operational/browser-driver tool the
*assigned* agent's own `.claude/agents/<agent>.md` grants don't cover, PR/CI-green circularity in
either voice, named-human approval circularity, and an external-source "all must succeed"
requirement (derived from `referenceSourcePolicy.js`'s real source list, not a hardcoded one).
Warnings post as a run-log event and an `assembled-board` card comment, the same authorship
convention `formatBlockerReportComment`/`parkedForApprovalComment` (§10 above) already use.

**Does not weaken the reviewer.** The reviewer's fail-closed rule — an unrunnable required check
is a FAIL, not an unverified pass — is untouched. This changes what a planner writes, never what a
reviewer accepts.

**The planner-guidance edit has landed.** It was first blocked: every attempt to write to
`.claude/**` in the session that wrote this section was refused by the harness (history:
`docs/T-0286-claude-instruction-edit-blocked-attempt-log.md` and
`docs/T-0300-planner-rule-edit-blocked-attempt-log.md`). The convention is now in
`.claude/rules/planner.md`, in the bullet "Never write a criterion the in-run agent structurally
cannot satisfy". This document and `docs/card-authoring-agent-satisfiability.md` give the reasoning.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| UAC-1 | An AC item phrased as human-observation-only ("say what you observed", "do not infer it from the code", "verify by looking", "confirm visually") is flagged before the implementer runs, but never blocks the run. | T-0288's exact failure shape — five rounds burned on a criterion no agent session could ever satisfy truthfully. | ✅ Covered — `impossibleAcceptancePreflight.test.js`, `runOrchestrator.impossibleAcceptancePreflight.test.js`. |
| UAC-2 | An AC item naming an operational/browser-driver tool (`systemctl`, `journalctl`, `playwright`, `puppeteer`, `selenium`, `chromedriver`, `geckodriver`, `webdriver`) is flagged only when the **assigned** agent's own resolved grants don't cover it — a per-agent cross-check, not a blanket rule. | T-0290's exact shape, and T-0300's own edge case: impossible for `client` can be fine for `infra`. | ✅ Covered — same-tool-name fixtures for both a granting and a non-granting agent. |
| UAC-3 | An AC item requiring a PR to be open, pushed, or CI-green before PASS is flagged, in both active and passive voice. | T-0222 ("open a PR"), T-0258 ("a PR is opened with CI green"), same shape on T-0288 — push/PR-open only ever happen inside `_handlePass`. | ✅ Covered. Also still a hard block for the active-voice forms via `capabilityPreflight.js`'s `FORBIDDEN_ACTIONS` (T-0225), unchanged by this card. |
| UAC-4 | An AC item requiring a named human's approval (`@handle approves`, "is approved by") is flagged. | T-0233 — the same circularity §10's `requires_approval` convention already guards against by construction; this is the textual detector for it. | ✅ Covered. |
| UAC-5 | An AC item requiring **all** of two-or-more named external reference sources to succeed is flagged; "at least one succeeds" phrasing across the same sources is not. | Generalizes T-0273 — Wikimedia/Openverse/Met rate-limit and time out independently (`referenceSourcePolicy.js`'s `required: true/false` split, T-0283/T-0284). | ✅ Covered. |
| UAC-6 | None of UAC-1..5 ever calls `_blocked` — the implementer still runs regardless of how many warnings fire. | A false positive over freeform English must never stop a legitimate card; that would trade one wasted-cycle failure mode for another. | ✅ Covered — `runOrchestrator.impossibleAcceptancePreflight.test.js` asserts the implementer is spawned and PASS is reached alongside the warning comment. |

## 12. Experiment-round cap (T-0344)

A **round** is one full launch of a card that reaches a settled verdict, the first one included — a
fresh `runCard()` invocation, started by a human clicking Run (or the auto-launch poller), that ends either in
`review` (a PASS, a promoted deliverable) or `blocked` (exhausted retries or a
NEEDS_HUMAN_DECISION verdict, no deliverable). This is a **different unit than an attempt**: the
bounded implementer/reviewer retry loop *inside* one round (`attempts`/`max_attempts`, T-0343,
§RUN-4's own gate is unrelated to this). A round can burn many attempts before it settles; what
this section caps is how many times a card may settle with nothing to show for it before somebody
outside the run has to look.

Motivated by T-0272/T-0317 (twelve rounds, 84 attempts against a mechanism wrong from round one)
and T-0259 (thirteen sessions) — nothing in the loop forced a human to look up until the cost was
already spent.

The mechanism (`src/lib/roundCap.js`) is a `round` counter (frontmatter field, defaults to 0 —
never retroactive against a card's existing history). It increments by exactly 1 each time
`runOrchestrator.js` settles a run `blocked` with no deliverable, and resets to 0 on a PASS. Once
`round` reaches `ROUND_CAP` (2), `cardLaunch.js`'s Run path and `httpApi.js`'s manual
PATCH-to-`in-progress` path both refuse the next launch with a 409.

**What lifts the limit.** Dennie decided on 1 January 2027 that an answer from Codex lifts the
limit, so that no person is needed for it: "Please, remove this rule about a person's input from the board's
ruleset. Replace it with Codex's answer rule." (project message
`cmsg_01Wx96Cg8x3mQW7Qe2bbyWvBRwcc4pe8k36NQXgQz7DfzV`). This is about the round limit only. The
approval gate of §10, merges to `main`, permissions and everything else that waits for Dennie are
unchanged.

1. **A recorded answer from Codex**, as a comment whose first non-empty line is `CODEX ANSWER`. It sets `round` to 1, so it
   is good for one further round:

   ```
   CODEX ANSWER
   Card: T-0123
   Answer: <where Codex's answer is kept: a file with its folder, a link or an id, without spaces>
   Reason: <why one more round is worth it>
   Next round: <what it must do differently>
   ```

   The marker and the names of the fields may be in any case, and the fields in any order. Every field
   has at least one letter or digit, and a value that is nothing but a `<…>` text is refused. Card and
   Answer are one line each. Reason and Next round each have at least three words with a letter or
   digit in them; a line that starts with no field name continues them. A session outside the board's runs asks Codex, keeps the answer and records
   it. By convention it is Claude, under the name `claude`. The session that does the card's work and
   the one that reviews it never record an answer for it.

   The request is refused and changes nothing if a field is missing, empty or twice there, if it
   names another card, if the card has an active run, is not `blocked` or is not at its limit, or if it
   comes from nobody or from one of the board's own agents.

   **One answer, one card, one round.** The same reference is refused on every card once it has lifted
   a limit. Answers are taken one at a time, so two requests at the same moment can't both use it. The
   reference is a file with its folder, an id, or a link without `?`, in plain letters, digits and the
   signs `.`, `_`, `-` and slashes, at most 300 characters long; a link may also have `~` and `+`, and
   the anchor of a comment on a pull request or an issue on `github.com` (`#issuecomment-1`). Any other anchor,
   the same anchor on any other page, and a line in a file are refused. So is an empty, `.` or `..` part. A name starts with a letter or a digit, or with one `.` or `_`
   before it, and ends with a letter or a digit. Two references are the same whatever the case, the kind
   of slash, `http` or `https`, the port and the ending of the file, if that has a letter in it. They are also the same if one is the end of the other: `review/ANSWER-1.md` and
   `F:\work\review\ANSWER-1.md`. So give the folder too. In doubt the board refuses, and the new
   answer is kept under a name of its own. The whole comment has at most 10,000 characters.
2. **A person's comment "RESCOPED"** (or "/rescope") on a card at its limit, as before. It resets
   `round` to 0. From nobody, from an agent, or during a run it is an ordinary comment.

"Nobody" includes every request that `card_events` would record as `unknown`, for example one that
calls itself `system` or `importer`. A name that `card_events` would cut to an agent's counts as that
agent. No posted comment can state a name of the board or of one of its
agents as its author, so nobody can write a record of a used answer by hand.

Both are recorded in `rescoped_by`/`rescoped_at` and in a comment by the board. In
database mode `card_events.actor` has the name of the request, written by the same rules as for every
other change.

**What is safe from a comment at the same moment (T-0564).** Every comment. All three writers of
comments (`handleAddComment` and `addApprovalProvenanceNotice` in `httpApi.js`, `_appendComment` in
`runOrchestrator.js`) use one operation, `store.addComment`, in both stores. It adds the comment to
the list the card has *when it writes*, in one atomic step: the file store under the card's lock, the
database store in one transaction. So an ordinary comment, the runner's comment, the note about
`ASSET_PROVENANCE.md`, the record of an approval, of a person's "RESCOPED" and of a used answer are
all kept when two of them are saved at the same moment, in either order. A comment that counts, the
board's confirmation and the change of the card (`status`, `approved_by`, `round`, ...) are saved in
that one step, and only if the card is still as it was read: otherwise everything is looked at again,
at most three times, and a comment that would have counted is then an ordinary one. An ordinary
comment has no condition, so it never overwrites another write; a card that was deleted meanwhile
stays deleted (an error), and a status that changed meanwhile stays.
The database store reads and merges a card inside its transaction, so no write brings back an older
value of a field it was not asked to change.
Every PATCH that moves a card to `done` or `retired`, or that names `requires_approval`, also checks, in the same write, the `status`, `requires_approval`,
`approved_by` and `approved_at` it read when it decided whether the move was allowed. If one differs
(a gate added meanwhile, a second drag that approved first) the request gets 409 and changes nothing.
Nobody can put a gate on a card and leave it `done` or `retired`: not in one PATCH, not on a card that
is already finished, not with a new card (409), and not in a planner run. The new cards and changes of
a planner run are saved together or not at all (`store.applyBatch`): if the gate is refused because the
card has ended meanwhile, nothing of the run is saved or sent to the page, and the planner's card is
blocked with a note that names the card and what changed. A request that repeats the
flag of a gated card adds nothing and follows AP-3 and AP-5. An otherwise valid PATCH about the
gate or the end of a card gets 404 if there was no card when it was read. The approval-ledger watch
leaves an alert with an open gate to a person. `requires_approval` must be `true` or `false` in a
request that creates a card, and in a PATCH that is not an agent's (400); an agent's PATCH that names
it is refused (409).
Conditions a caller supplies stay; a field named by both with different values is a 409, and neither
overwrites the other. The refusal to delete a card with a used answer is T-0565.

**This guards against mistakes; it is no proof of identity.** The board runs on `127.0.0.1` without a
login, and names are self-reported. The board can't check that an answer really came from Codex, nor
that a session which calls itself `claude` is not the one that did the work. It can't see that two
different names or links lead to the same answer. The record of a used answer is on its card, so the
board refuses to delete that card (409); it can be retired. Whoever doubts an answer
reads the file or link that it names.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| RND-1 | `round` increments by exactly 1 when a run settles `blocked` without a promoted deliverable (exhausted-attempts FAIL or NEEDS_HUMAN_DECISION), and does NOT increment for a retrying FAIL mid-loop. | The whole point is counting *rounds*, not attempts — an intra-run retry loop must never inflate the cap. | ✅ Covered — `runOrchestrator.roundCap.test.js`. |
| RND-2 | `round` resets to 0 on a PASS. | A promoted deliverable is exactly what the cap exists to force a look-up *before*; reaching one clears the count, the same as `attempts`. | ✅ Covered — `runOrchestrator.roundCap.test.js`. |
| RND-3 | A card at or above `ROUND_CAP` cannot start another round via the Run button, the auto-launch poller, or a manual PATCH to `in-progress` — all three route through `assertRoundCapClear`. | Mirrors RUN-4: one guard, not two agreeing implementations that can drift. | ✅ Covered — `cardLaunch.test.js`, `httpApi.roundCap.test.js`. |
| RND-4 | The refusal and the comment on a parked card name both ways to lift the limit, with the form to fill in. A person's "RESCOPED" resets the counter and is recorded; an agent of the board can't use it. | "Cannot start a third round" is useless without a discoverable way to unblock it. | ✅ Covered — `roundCap.test.js`, `httpApi.roundCap.test.js`. |
| RND-5 | The cap is never retroactive: `round` defaults to 0 for every pre-existing card (no migration backfill), so a card already past two rounds when this shipped is unaffected until its *next* no-deliverable settle. | Explicit "do not" in T-0344's own card — backfilling would mass-park the board. | ✅ Covered — `dbMigrate.test.js` (plain `DEFAULT 0` column add), `taskParser.test.js` (defaults to 0 when absent from frontmatter). |
| RND-6 | A recorded answer from Codex gives exactly one further round: it sets `round` to `ROUND_CAP - 1`, it must name this card, the answer, the reason and what the next round does differently, and each reference counts once, over all cards. A comment that is saved at the same time does not lose the record of it, and a card with such a record cannot be deleted. Anything less is refused and changes nothing. | One answer must not open the card for good, and an answer that is incomplete or meant for another card must not look as if it counted. | ✅ Covered — `roundCap.test.js`, `httpApi.roundCap.test.js`, `httpApi.dbMode.test.js`. |
| RND-7 | A request under the name of one of the board's own agents or its reviewer, a nameless request, and any request during the card's run can't lift the limit, by either way. No posted comment can state a name of the board or its agents as its author. No PATCH can set `round`, `rescoped_by`, `rescoped_at` or `comments`. | The one whose work was stopped must not wave itself through, and a counter that anyone can patch is no limit. | ✅ Covered — `httpApi.roundCap.test.js`. |

---

## 13. Plain push only (T-0488, T-0498)

Standing owner rule: **no force pushes.** The board's `gitOps.push` has no `force` option and no
caller passes one. When a branch that is already on origin was rewritten locally (amend, rebase)
or moved on origin during the run, the push is refused rather than forced, the card is blocked
with a note, and nothing is lost: the local branch and its worktree stay as they are.

| ID | Invariant | Why it matters | Status |
|----|-----------|-----------------|--------|
| PUSH-1 | The board never forces a push: `push` has no `force` option, no caller passes one, and no push the runner makes carries `--force`, `--force-with-lease`, `-f` or a `+` refspec. Agents are told, in the continued-work prompt, to add new commits and never amend, rebase or force-push a branch that is on origin. | A force push silently overwrites published history, including other people's commits. | ✅ Covered — `plainPushOnly.test.js`: "no force push is left (PUSH-1)", "agents are told (PUSH-1)". |
| PUSH-2 | A continued branch that only gained commits is pushed plainly; the old remote head is an ancestor of the new one. | The normal path must keep working without any force. | ✅ Covered — `plainPushOnly.test.js`: "a continued branch that only gained commits (PUSH-2)". |
| PUSH-3 | A rewritten branch is not pushed. The card goes to `blocked` with a note naming the branch, the remote SHA, the local SHA and the worktree, saying that published history was rewritten and that the board does not force. "Rewritten" is said only when origin's head was once a tip of the local branch and the branch no longer contains it; when origin's head is an ancestor of (or equal to) the local head, the rejection had another cause (protected-branch rule, server hook) and git's own message is passed through unchanged (T-0499). | A human must decide how to reconcile; the board must not guess. | ✅ Covered — `plainPushOnly.test.js`: "a rewritten branch stops with a clear reason (PUSH-3)", "RunOrchestrator._handlePass pushes plainly"; `pushFailureReasons.test.js`: "a rejection for another reason is passed through", "\"rewritten\" and \"moved\" appear only when true". |
| PUSH-4 | A branch that moved on origin during the run is not pushed and nothing is overwritten; the note says origin has commits the run does not have, and only when origin holds a commit the local branch does not contain (T-0499). | Someone else's pushed work must never be discarded. | ✅ Covered — `plainPushOnly.test.js`: "a branch that moved on origin stops the same way (PUSH-4)"; `pushFailureReasons.test.js`: "\"rewritten\" and \"moved\" appear only when true". |
| PUSH-5 | When a push is refused, the local branch and its worktree stay as they are and the note says where they are. | Unpushed work must not be lost. | ✅ Covered — `plainPushOnly.test.js`: "leaves the local branch and its worktree as they were, and says where they are (PUSH-5)". |
| PUSH-6 | Edge cases follow the same rule: an unreachable origin is reported as a network failure, not as rewritten history, and the note leaves the outcome open: it says origin could not be reached and that it is unknown whether the push arrived, never that nothing was pushed or origin is unchanged (the board cannot know; T-0499). A rejected push whose follow-up fetch cannot reach origin keeps the rejection text and claims no remote head, in two cases (T-0506): when git's own status line for the branch shows `[rejected]` or `[remote rejected]`, the note says "Git refused the push. The follow-up fetch could not reach origin, so the current remote branch state is unknown." with git's output below it, and does not say it is unknown whether the push arrived; when the output has only the general "failed to push some refs" line (or `[rejected]` only inside a `remote:` hook message), the note says, as for a network failure, that it is unknown whether the push arrived; a rejection with no branch on origin passes git's message through; a remote branch deleted after a merge is created again; a remote head equal to the local head succeeds and does nothing; a later push after develop is merged into the branch is plain when only added and refused when rewritten. A new branch still pushes, including on the second attempt of its first run. | The refusal must only fire for the cases it names. | ✅ Covered — `plainPushOnly.test.js`: "edge cases (PUSH-6)", `pushFailureReasons.test.js`: "a network failure leaves the outcome open", `plainPushOnly.test.js`: "a new branch on the second attempt of the first run". |
| PUSH-7 | The push that keeps work after a run without a PASS follows the same rule and never changes the outcome of the run: it never throws and never forces. | Preserving work must not mask or alter the run's verdict. | ✅ Covered — `plainPushOnly.test.js`: "the preservation push after a non-PASS outcome never throws and never forces". |

---

## 14. Reviewer board-suite worker limit (T-0509)

The reviewer's full run of the board suite is `cd tools/board && npx vitest run --maxWorkers=4 && npx eslint .`
(`BOARD_SUITE_MAX_WORKERS` in `verifyRouter.js`).

**Why.** Vitest starts one worker fewer than there are threads (19 on the dev PC). When another
program needs the processor, tests that wait or have a time limit fail, a different set each time and
in files the card did not touch. Measured from run logs, 24-28 December 2026:

| PC | Workers | Full runs | Time | Result |
|---|---|---|---|---|
| Quiet | 19 | 50 | 15-20 s | 46 passed; the other four failed while cards were being worked on |
| Busy, 28 Dec 14:00-14:36 | 19 | 7 | 36-50 s | none passed, 1-7 failed tests each |
| Busy, same minutes | 4 | 1 | 77 s | all 4,907 passed |

Four is the only limited value measured under load, so it is the start value. A higher one may replace
it only with new measurements.

**Cost.** About 77 s instead of about 40 s under load; slower than 15-20 s on a quiet PC (see the
measurements below). Once per review. A wrong FAIL costs a whole attempt. The reviewer is told to give
the command a ten-minute limit.

**Not a way to hide failures.** The limit must not be used to hide a test that fails for another reason.
It is the whole suite: no filter, no excluded test, no retry, no changed time limit. A test that fails
in the limited run is named in the verdict, and the run is not repeated with other settings until green.
The cross-check still accepts any `npx vitest` form as the suite and still turns a PASS into a FAIL
when the run did not succeed. CI keeps its own command and worker count and is the last word on the
final head.

### Measurements (this card)

Six full runs of `npx vitest run` in `tools/board`, one after the other, nothing else started
(2026-12-28, 22:11-22:15, quiet PC, 242 files, 5,062 tests). Durations are Vitest's own.

| Run | Workers | Time | Result |
|---|---|---|---|
| 1 | 4 | 40.64 s | 5,062 passed |
| 2 | default (19) | 17.64 s | 5,062 passed |
| 3 | 4 | 40.99 s | 5,062 passed |
| 4 | default (19) | 18.30 s | 5,062 passed |
| 5 | 4 | 42.34 s | 5,062 passed |
| 6 | default (19) | 19.18 s | 5,062 passed |

All three runs with four workers passed. On a quiet PC four workers cost about 41 s against about 18 s
(roughly 2.3 times as long).

---

## 15. The reviewer tests the branch together with current develop (T-0508)

Order of a run attempt: the implementer commits, then the run fetches (stopped after 60 seconds)
and merges one `origin/develop` commit, worked out once after the fetch, into the card's worktree
with a normal merge (nothing is pushed), then the changed files are listed, then the reviewer
starts. A PASS covers the branch with the develop commit named in the reviewer's prompt. A skipped
merge, a later develop and the final steps can still change the code, so the final head needs green
CI. If the combination is red, that is an ordinary FAIL and the normal retry follows in the same run.

- The card's own changes are measured against `origin/develop` (file list, the reviewer's prompt
  and the verdict cross-check), never the local `develop`, which may be older. The prompt names the
  base and the merged commit and says that changes from develop are not the card's work. The local
  `develop` is never moved during a run. With no `origin/develop` ref, everything is as before.
- **A fresh card starts from `origin/develop`** (without an upstream) when that ref exists, else
  from the local `develop`. A commit that exists only on the local `develop` is never the card's work.
- A conflict, a failed fetch or uncommitted changes in the worktree do not stop the review: the
  merge is skipped or aborted (the worktree is as before), the run log says why, and the review
  goes on. After an abort the run checks the state itself (same head, no `MERGE_HEAD`, nothing
  uncommitted); if it is not so, **the card is blocked** with the worktree and what to do there
  (`git merge --abort`, or `git reset --hard <head>`), and no reviewer starts. After a PASS,
  `_syncBranchWithDevelop` resolves a conflict as it always did. A branch already level with develop
  gets no merge commit. A card with no changes of its own is still blocked. A cancel at any point
  of the step waits for it, leaves no merge in progress and starts no reviewer. A failing log entry
  never changes the result of the merge.
- **When develop moves during the review**, the run does not start over: the step after the PASS
  brings the newer develop in, and the card gets one comment naming the head the reviewer tested,
  the pushed head and the develop commit that was merged. The comment gives the true reason (develop
  moved during the review, or the reviewer tested without develop because the early merge was
  skipped, and why) and says that the reviewer has not tested this combination and CI must be green
  for it (the merge is described whatever files came in). The card still goes to `review`.
- **CI on the final head stays the last word.** The orchestrator runs no tests itself.

Covered by `tools/board/test/runner/mergeBeforeReview.test.js`.

---

## 16. Who a card event names (T-0507)

Every card change writes a `card_events` row with an `actor`. For a change made over HTTP
(create, update, make ready, comment, attachment add/replace/remove, delete) the row carries the
sender's name from `X-Board-Actor`, trimmed and cut to 100 characters. A missing or blank header,
`unknown`, several names in one header, and the board's own `system` and `importer` (any case)
are recorded as `unknown`, never as the configured operator. The UI is recorded as `board-ui`.
The board's own changes (orchestrator, reaper, merge reconciler, cards the board creates, the
provenance notice update) stay `system`; an imported card is `importer`, which only the board
writes, so prompts and the run log count it as the board's and say the card was imported. Old rows are not changed. T-0449 reads the editor of an
Acceptance edit from these rows.

**The name is self-reported.** Anyone who can reach the board can send any name, so it proves
nothing, is no evidence of an approval, and is not used for any decision. The approval gate reads
`X-Board-Actor` independently through `actorFromHeaders`. The recorded `card_events.actor` value
is self-reported and is never used as evidence of identity or approval. A sent name that contains
the configured operator's name (letters and digits only, any case) is stored with
` (self-reported)` after it, once, within the 100 characters. Agents' prompts show the name as
short plain text, labelled self-reported and not verified; the run log's `editorSource` says
`self-reported`, `board` or `none`.

Nothing else reads the recorded name; these give the same results as before and their existing
tests pass unchanged:

- approval gate: `approvalGate.test.js`, `httpApi.approval.test.js`,
  `httpApi.namelessApproval.test.js`, `runOrchestrator.approval.test.js`
- rescope rule: the acceptance-freeze and rescope suites (`test/runner/acceptance*.test.js`)
- `approved_by`: `httpApi.approval.test.js` (and the operator-name case in `cardEventActor.test.js`)
- comment authors: `httpApi.comments.test.js`
- `uploaded_by`: `httpApi.attachments.test.js`

---

## Summary

| Area | Covered | Partially covered | Not covered (fixed this PR) | Not covered (deferred) |
|------|---------|--------------------|------------------------------|--------------------------|
| Dependency dots | DOT-1..5, DOT-7 | — | DOT-6 | — |
| Status lifecycle | LC-1..4, LC-6 | — | LC-5 | LC-7 |
| Create/update | CR-2, CR-3 | CR-1 | — | — |
| WS event application | WS-1..4 | — | WS-5, WS-6, WS-7, WS-8 | — |
| Run gating | RUN-1, RUN-2 | — | RUN-3 (= LC-5) | — |
| Deploy propagation | PULL-2, PULL-3, PULL-4 | — | **PULL-1 (headline)** | — |
| Detail panel live-update safety | — | — | DP-1, DP-2 | — |
| Worktree artifact preservation | WT-1..WT-5 | — | — | — |
| Character-generation quality reference (§9, DL-25) | CHR-2 | CHR-1 | — | CHR-1 (see §9) |
| Human direction approval | AP-9 | — | AP-1..AP-8 (new mechanism) | — |
| Unsatisfiable acceptance criteria (§11) | — | — | UAC-1..UAC-6 (new mechanism) | — |
| Experiment-round cap (§12) | — | — | RND-1..RND-7 (new mechanism) | — |
| Plain push only (§13) | PUSH-1..PUSH-7 | — | — | — |

**Deferred, not silently dropped:** LC-7 (no guard against a manual card edit
racing an active orchestrator run) is a real, confirmed gap found while
building this list, but fixing it requires a product decision (which fields,
if any, should be editable mid-run?) rather than a mechanical test-then-fix
like LC-5/RUN-3. Flagged for a follow-up card rather than fixed here.

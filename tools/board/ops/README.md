# Board ops scripts

Operational scripts for the assembled board that run on the WSL box outside
the board application itself: asset export/backup to Google Drive, and a
daily integrity checker. These are copied here from `~/.local/bin` and
`~/.config/systemd/user` for version control and backup — they are **not**
imported or built as part of the app. See "Deploying changes" below.

This directory also holds `comfyui-regime.json` and `comfyui/` (T-0322): the
declared ComfyUI determinism regime and a version-controlled reconstruction
of its launcher, checked by `tools/board/scripts/checkComfyUiRegime.js`
(part of the JS/Vitest-tested board tooling, not this Python integrity
checker — see that script's own header and
[`docs/comfyui-setup.md#determinism`](../../../docs/comfyui-setup.md#determinism)
for why it's a separate check rather than a new function in
`board-integrity-check.py`: this agent's toolchain can run and TDD Node/
Vitest, not Python/pytest, and TDD is non-negotiable for either).

## Data flow

```
board API (GET /api/tasks, GET /api/tasks/:id/attachments/:filename)
        |
        v
board-assets-stage.py   -- re-derives $BOARD_ASSETS_EXPORT_ROOT/<task-id>/
        |                  (MANIFEST.md + attachment files) from each card's
        |                  `attachments` metadata; writes index.json.
        |                  Read-only against the board. Pinned (hand-curated)
        |                  task dirs are left untouched. Staging (which tasks
        |                  get a directory) is attachment-driven; the
        |                  *counts* in index.json are not (T-0320) -- each
        |                  task carries both `committedAssetCount` (files
        |                  actually committed under assets/final/ at the
        |                  card's branch/develop, via `git ls-tree` +
        |                  provenance-sidecar attribution, shelled out to
        |                  `node tools/board/scripts/countCommittedAssets.js`)
        |                  and `attachmentCount` (the old, attachment-derived
        |                  count -- review material, not shipped output).
        v
board-assets-drivemap.py -- ensures a Drive subfolder exists per staged task
        |                   dir under a fixed parent folder, writing/updating
        |                   $BOARD_ASSETS_EXPORT_ROOT/.drive-folders.json
        |                   (task-id -> Drive folder ID).
        v
board-assets-copy.py    -- `rclone copy` (idempotent) of each staged task dir
        |                  to its mapped Drive folder.
        v
   Google Drive

board-assets-sync.sh  -- wraps stage -> drivemap -> copy under a single
                          flock, logs to ~/.local/state/board-assets-sync/sync.log.
                          Aborts before drivemap/copy if stage fails.

board-integrity-check.py -- separate, read-only daily check: cross-checks the
                             board DB against the live API, on-disk attachment
                             files, SQLite health (PRAGMA integrity_check),
                             backup freshness/size delta, and staged-export
                             freshness. Logs findings; does not modify
                             anything.

board-db-backup.sh -- separate, daily: runs the app's own `npm run backup:db`
                       (tools/board/scripts/backupDb.js, a WAL-safe online
                       backup via better-sqlite3, read-only against the live
                       db), then prunes old files under
                       <dataDir>/backups/ to a retention count. Runs at 03:00,
                       ahead of board-integrity-check.py's 03:20 backup-
                       restorability check, so a fresh backup always exists
                       for it to validate. After the local prune, it also
                       uploads the newest local snapshot to a dedicated Drive
                       folder (same `gdrive:` remote as the asset pipeline)
                       and prunes that Drive folder down to a small retention
                       count, so the DB survives a machine reload/wipe even
                       though local retention stays at 14.
```

The Notion reconcile step (syncing staged/Drive-pushed assets into Notion)
runs as a separate Claude scheduled task, not on this box, and is out of
scope for these scripts.

`board-vet-and-ready.sh` (T-0384) is a separate, independent job -- it does
not participate in the asset/backup/integrity pipeline above. See its own
section below.

`board-ledger-export.sh` (T-0434) is also separate and independent -- see
"Scheduled approval-snapshot publication (T-0434, T-0520, T-0521)" below.

## Scripts

| Script | Purpose |
|---|---|
| `board-assets-stage.py` | Re-derive the staged export tree from the live board (read-only against the board; writes only under `EXPORT_ROOT`). |
| `board-assets-drivemap.py` | Resolve/create one Google Drive subfolder per staged task dir; persists the id map. |
| `board-assets-copy.py` | Idempotent `rclone copy` of each staged, mapped task dir to its Drive folder. |
| `board-assets-sync.sh` | Orchestrates stage -> drivemap -> copy under a single `flock`; used by the hourly timer. |
| `board-integrity-check.py` | Read-only daily health check (DB integrity, DB<->API<->attachments consistency, backup freshness, staged-export freshness). Also warns, without failing, when `npm run check:model-inventory` finds that `INSTALLED_MODELS` and the ComfyUI model folders disagree (T-0413). |
| `board-db-backup.sh` | Runs the app's `npm run backup:db` (WAL-safe online backup) then prunes old backups under `<dataDir>/backups/` to a retention count; used by the daily timer. Also uploads the newest backup to Drive and prunes the Drive folder to a small retention count. |
| `check-comfyui-regime.sh` (T-0322) | Wrapper for `npm run check:comfyui-regime` (`../scripts/checkComfyUiRegime.js`, part of the ordinary `tools/board` npm/Vitest project, **not** copied to `~/.local/bin` itself), following the same `flock` + timestamped-log pattern as `board-db-backup.sh`. Read-only against ComfyUI (`GET /system_stats` only). Fails loudly if the live server's `argv` has drifted from the regime declared in `comfyui-regime.json`, in either direction. See `docs/comfyui-setup.md#determinism`. Also invocable directly (ad hoc or from an asset-generation preflight) without this wrapper. |
| `vetAndReady.sh` (T-0384) | `flock`-guarded wrapper for `npm run vet:ready -- --apply` (`../ops/vetAndReady.js`, part of the ordinary `tools/board` npm/Vitest project, **not** copied to `~/.local/bin` itself). See "Nightly vet-and-ready (T-0384)" below. |
| `board-ledger-export.sh` (T-0434) | `flock`-guarded wrapper for `npm run export:ledger:scheduled` (`../ops/exportApprovalLedgerScheduled.js`, part of the ordinary `tools/board` npm/Vitest project, **not** copied to `~/.local/bin` itself). See "Scheduled approval-snapshot publication (T-0434, T-0520, T-0521)" below. |

## Install locations on the box

- Scripts: `~/.local/bin/` (executable, on `$PATH`)
- systemd user units: `~/.config/systemd/user/`

## Environment variables

| Variable | Used by | Default |
|---|---|---|
| `BOARD_API_BASE` | stage, integrity-check | `http://127.0.0.1:4173` |
| `BOARD_ASSETS_API_TIMEOUT` | stage | `15` (seconds) |
| `BOARD_API_TIMEOUT` | integrity-check | `15` (seconds) |
| `BOARD_ASSETS_EXPORT_ROOT` | stage, drivemap, copy, integrity-check | `/mnt/f/PetProjects/board-assets-export` |
| `BOARD_REPO_ROOT` | stage | `~/dev/assembled-board` (repo checkout, to locate `countCommittedAssets.js` and resolve git refs against -- this script itself is deployed standalone to `~/.local/bin`, see "Deploying changes" below) |
| `BOARD_ASSETS_BASE_BRANCH` | stage | `develop` (ref a card's committed-asset count resolves against when the card has no recorded `branch`) |
| `BOARD_ASSETS_COUNT_TIMEOUT` | stage | `30` (seconds, per-card `countCommittedAssets.js` subprocess) |
| `BOARD_NODE_BIN` | stage | `node` (override to an absolute path if `node` isn't on systemd `--user`'s PATH, e.g. an nvm install -- same reasoning as `~/.local/bin/rclone` below) |
| `BOARD_DB_PATH` | integrity-check | `~/.local/share/assembled-board/board.db` |
| `BOARD_ATTACHMENTS_DIR` | integrity-check | `<dirname of BOARD_DB_PATH>/attachments` |
| `BOARD_BACKUPS_DIR` | integrity-check | `<dirname of BOARD_DB_PATH>/backups` |
| `INTEGRITY_SAMPLE_SIZE` | integrity-check | `15` |
| `INTEGRITY_FRESHNESS_MAX_AGE_HOURS` | integrity-check | `2` |
| `INTEGRITY_BACKUP_DELTA_MIN` | integrity-check | `10` |
| `INTEGRITY_BACKUP_DELTA_PCT` | integrity-check | `0.1` |
| `INTEGRITY_LOG_DIR` | integrity-check | `~/.local/state/board-integrity-check` |
| `BOARD_REPO_ROOT` | db-backup | `~/dev/assembled-board` |
| `BOARD_DATA_DIR` | db-backup | `~/.local/share/assembled-board` |
| `BOARD_DB_BACKUP_RETENTION` | db-backup | `14` (local backups kept before pruning) |
| `BOARD_DB_BACKUP_RCLONE_REMOTE` | db-backup | `gdrive:` |
| `BOARD_DB_BACKUP_DRIVE_DIR` | db-backup | `Assembled — DB Backups` (Drive folder, created if missing) |
| `BOARD_DB_BACKUP_DRIVE_RETENTION` | db-backup | `2` (Drive copies kept before pruning) |
| `BOARD_REPO_ROOT` | ledger-export | `~/dev/assembled-board` (repo checkout; only asked for its remote URL) |
| `BOARD_LEDGER_EXPORT_REMOTE` | ledger-export | `origin` |
| `BOARD_LEDGER_EXPORT_LOG_DIR` | ledger-export | `~/.local/state/board-ledger-export` |
| `BOARD_TASK_STORE` | ledger-export | `db` (forwarded to the exporter subprocess -- the live board's own mode; `exportApprovalLedger.js` itself defaults to `fs`, so this job overrides that default rather than inheriting it) |

`board-assets-drivemap.py` and `board-assets-copy.py` also depend on an
`rclone` remote named `gdrive:` (configured separately via `rclone config`,
not read from these scripts) and call the `rclone` binary at
`~/.local/bin/rclone`. The Drive parent folder ID is hardcoded in
`board-assets-drivemap.py` (`PARENT_FOLDER_ID`) — it is a folder identifier,
not a credential; the actual Drive auth lives in rclone's own config.
`board-db-backup.sh` reuses the same `gdrive:` remote but uploads to a plain
named folder off the Drive root (`BOARD_DB_BACKUP_DRIVE_DIR`) rather than a
folder-ID lookup, since it only ever needs the one destination.

## systemd timers

| Timer | Schedule | Runs |
|---|---|---|
| `board-assets-sync.timer` | hourly (`OnCalendar=hourly`, ±120s random delay) | `board-assets-sync.sh` |
| `board-db-backup.timer` | daily at 03:00 (±120s random delay) | `board-db-backup.sh` |
| `board-integrity-check.timer` | daily at 03:20 (±300s random delay) | `board-integrity-check.py` |
| `check-comfyui-regime.timer` (T-0322) | hourly (±120s random delay) | `check-comfyui-regime.sh` |
| `board-vet-and-ready.timer` (T-0384) | daily at ~01:00 (±300s random delay) | `board-vet-and-ready.sh` |
| `board-ledger-export.timer` (T-0434) | every 4 hours (`OnCalendar=*-*-* 0/4:00:00`, ±120s random delay) | `board-ledger-export.sh` |

All timers are `Persistent=true` (catch up on a missed run after the box was
off) and installed under `~/.config/systemd/user/`, enabled with
`systemctl --user enable --now <timer>`.

`check-comfyui-regime.timer`'s unit files are new as of T-0322
(`tools/board/ops/systemd/check-comfyui-regime.service` and
`tools/board/ops/systemd/check-comfyui-regime.timer`). When T-0322 was
written they had not been deployed: no agent had shell access to the WSL box
outside the repo checkout's own Node/npm/git tools. The installation has
happened since: the timer is installed and enabled (seen on the live machine
on 31 December 2026, when it had run that day). The commands (`cp` to
`~/.local/bin` / `~/.config/systemd/user`, then `systemctl --user enable --now
check-comfyui-regime.timer`, the same "Deploying changes" step below) stay as
the way to install it again. `npm run check:comfyui-regime` still runs the
check by hand.

`board-vet-and-ready.timer`'s unit files are new as of T-0384
(`tools/board/ops/systemd/board-vet-and-ready.service` and
`tools/board/ops/systemd/board-vet-and-ready.timer`). They were
**deliberately not installed or enabled** at first -- see "Nightly
vet-and-ready (T-0384)" below for why this one was different from every other
row in this table. The installation has happened since: the timer is installed
and enabled (seen on the live machine on 31 December 2026, when it had run
that day).

## Nightly vet-and-ready (T-0384)

`vetAndReady.js` (`tools/board/ops/vetAndReady.js`) is a WSL-native
replacement for the external `nightly-infra-prep` scheduled task, which runs
in a cloud sandbox with no WSL and so cannot reach `~/dev/assembled-board` or
`127.0.0.1:4173` directly -- it either fails outright or coin-flips on a
browser-JS fallback. Run natively here instead, it has full git and board API
access, so it implements every vetting rule for real.

**Which cards it considers (T-0433).** Backlog `code` cards of two agents,
`infra` and `client` (`ELIGIBLE_AGENTS` in `src/lib/vetAndReady.js`, a fixed
list, not a setting). Both write code and need no graphics card. `assets` and
`audio` are out because they drive the image and sound generators: quiet hours
do not protect against that, since a card readied at night could start at 10:00
with nobody watching. `requires_approval` cards are out whoever their agent is,
and so are `server`, `generic`, `planner` and `dispatch` (adding one is a
one-line change with its own review) and `artifact` cards. A `client` card that
names an unmerged branch is skipped by rule 2 like any other.

The vetting rules:

1. Every dependency of a candidate card is `done` or `retired` (mirrors the
   auto-launch poller's own satisfied-dependency test,
   `autoLaunchPoller.js`'s `SATISFIED_DEP_STATUSES`).
2. The card is not already satisfied by merged work. Checked two ways on the
   base branch, both mechanical (no path content is ever read, no acceptance
   prose is interpreted): a message `git log <base-branch> --grep=<card-id>`,
   and -- for every path-looking token named in the card's own `## Acceptance`
   section (`extractAcceptancePaths`) -- a path-scoped `git log <base-branch>
   -- <path>` (does that path have *any* history on the base branch at all).
   Either kind of hit is treated as "possibly already satisfied" and skips
   the card; a `git` error on either check does too. A **missing** hit on
   both is what clears a card -- absence of a card-id mention alone is never
   sufficient on its own (Codex review 2026-09-18, finding 2: a commit can
   implement a card's whole acceptance without ever mentioning the card id).
   Reviewer FAIL round, 2026-09-18 (AC 10): an absent card-id hit alone is
   *still* not clearance -- if the acceptance section names no checkable
   path at all, there is no mechanical evidence in either direction, so the
   card is skipped as uncertain rather than cleared. There are exactly three
   outcomes: mechanical acceptance evidence (a named path with no history on
   the base branch), an explicit recorded vetting decision (none exists in
   this corpus today), or skip-as-uncertain. See `src/lib/vetAndReady.js`'s
   `mergedWorkCheck` for the documented limit of what a mechanical check can
   safely claim beyond this.

   Two refinements (T-0487), both in `mergedWorkCheck`:

   - **A mention is not a match.** A develop commit counts as the card's own
     work only if the whole card number is in its subject line
     (`T-0480: ...`, `... (T-0480)`, `Merge pull request #470 from
     dennie-seth/feature/T-0480`), or a body line says it closes, implements
     or completes that card. In a body the verb stands directly before the
     number, with only "card" or "#" between, and is not negated: "Closes
     T-0480", "Closes card T-0480" count; "Implements T-0481 and references
     T-0480" and "Does not implement T-0480" do not count for T-0480. Two
     more rules (T-0512): **a list counts for each number** ("Closes T-0480,
     T-0481" and "Closes T-0480 and T-0481" are the work of both cards; the
     list ends at the first other word or at the line break), and **a negated
     verb counts for none** ("Cannot implement T-0480", "Does not fully
     implement T-0480"; the negation reaches only its own clause, so "T-0481
     is not done, closes T-0480" still counts for T-0480). A plan document or ledger update that only names
     the number in its body is ignored. `T-0480` never matches `T-04801`; a
     subject naming several cards counts for each. A revert commit naming the
     card is not merged work, and the card is skipped as uncertain, even when
     develop also has the card's own commit (commit plus revert is uncertain,
     not "already satisfied"). The
     path rule is unchanged: no acceptance path is still uncertain, and a
     path with history on develop is still a skip.
   - **Waiting work is caught.** Once per run, after `git fetch --prune
     origin`, the job reads the whole list of branches on `origin`. Every
     backtick-quoted name in the card's text, whatever its prefix (`qa/...`,
     `feature/...`, none), plus the card's own `feature/<card id>`, is
     compared with that list by its whole name (`qa/` or `feature` alone match
     nothing). The base branch, `main` and `HEAD` are never taken. A branch
     that exists there and is not merged into the base branch skips the card
     with "finished work waits for review on `<branch>`". A branch gone from
     `origin`, or already merged, is ignored. If git fails or a branch cannot
     be checked, the card is skipped as uncertain.
   - **The fetch cannot hang.** It has a 60 second limit and runs with
     `GIT_TERMINAL_PROMPT=0`. After a timeout every card that reaches this
     check is skipped as uncertain and the reason says the fetch timed out; no
     card is readied.
   - **A dry run is not read-only for git.** It changes no card, but the
     fetch updates and prunes the remote-tracking refs of the checkout.
   - **Known and accepted:** T-0466 and T-0467 are built on the board although
     they name a `qa/` branch, as T-0472 was. This job skips such cards and
     they are readied by hand. There is no marker or exception for them.
3. The card's body carries none of a fixed set of superseding/held marker
   rules (`HELD`, `RE-SCOPED`/`RESCOPED`, `SUPERSEDED`, "This section
   governs", "stop and report"/"stop-and-report", a `## Finding` heading),
   matched case-insensitively and tolerant of real punctuation/spacing
   variants (Codex review 2026-09-18, finding 1) -- see
   `SUPERSEDED_MARKER_RULES` in `src/lib/vetAndReady.js`.
4. DAG order is respected -- enforced by rule 1 itself, since `ready` is
   never a satisfied dependency status, so a dependent card whose
   prerequisite is only being readied this same run still fails rule 1.
5. At most 4 cards are readied per run, highest priority first then lowest
   numeric id. This is a hard ceiling: `BOARD_VET_READY_CAP` can lower it,
   never raise it, and the ceiling is enforced twice -- once in config
   parsing (`resolveConfig`) and again inside `vetAndReady()` itself at the
   selection boundary (Codex review 2026-09-18, finding 4).

It **only ever** writes `status: "ready"` via `PATCH /api/tasks/:id` on
cards that pass every rule -- never `POST /api/tasks/:id/run`, never a
merge, never a deploy, never a body edit. **Dry run is the default**;
`--apply` is required to write anything. It also reads `GET /api/poller`
(T-0383) for the auto-launch poller's own state and degrades gracefully --
never throwing -- to a documented "poller state unavailable" summary line on
any board deployment that predates T-0383.

**Apply mode revalidates every candidate immediately before its write**
(Codex review 2026-09-18, finding 3): the poller fetch and the per-candidate
`git log` calls earlier in the same run are enough time for a card to change
underneath it. Right before each write, `applyReadiedCards` re-fetches the
full task list fresh and re-runs `revalidateCandidate` (status, eligibility
scope, approval flag, body markers, dependencies -- everything except the
git-based merged-work check, which doesn't go stale within a run) against
that fresh snapshot; a candidate that no longer passes is skipped and
reported, never written. `findChangedVettedFields` (T-0384 FIX ROUND 4,
Codex P2 #1) additionally compares that fresh snapshot against the
candidate's ORIGINAL, selection-time snapshot -- what every rule actually
vetted -- so a body/acceptance change to a DIFFERENT but still eligible-
looking value (no Held marker, still eligible, deps still fine) is caught
too; `revalidateCandidate` alone only re-checks the fresh snapshot against
itself and has nothing to compare it against. The write itself carries the
ORIGINAL snapshot's status as an `X-Board-Expected-Status` header AND a full
field fingerprint (`X-Board-Expected-Fields` -- status, agent,
deliverable_type, requires_approval, depends_on, and a hash of body, built
by `buildExpectedFields`), which `PATCH /api/tasks/:id` enforces as a
server-side precondition (`StaleWriteError` -> 409) so a card whose body,
agent, deliverable_type, or depends_on changes in the small remaining gap
between that re-check and the write landing -- not just its status -- is
refused, not silently overwritten, instead of racing (T-0384 FIX ROUND 2,
Codex P2 #1). `FsTaskStore` additionally serializes every mutating call for
a given id through a per-instance async lock so this precondition check and
the write it guards can't be interleaved by a second call on the same id
within this same store instance/process (Codex P2 #2) -- see the guarantee
each store actually makes, spelled out precisely in `fsTaskStore.js`'s
constructor comment and `dbTaskStore.js`'s `update` comment (neither claims
cross-process safety).

**Dependency status is enforced INSIDE the atomic write itself, not just in
a preceding GET** (T-0384 FIX ROUND 4, Codex P2 #2): the write also carries
`X-Board-Require-Dependencies-Satisfied: true`, which `DbTaskStore.update`
re-checks by re-reading each dependency's status from inside the same
synchronous transaction as the write, and `FsTaskStore.update` re-checks
inside its existing per-id lock -- both refuse the transition
(`DependencyNotSatisfiedError` -> 409, naming the dependency and its current
status) if a dependency regressed out of `done`/`retired` in the gap between
this job's own pre-write re-fetch and the PATCH actually landing.

**The FS lock now also covers dependency ids, not just the candidate's own
id** (T-0384 FIX ROUND 5, Codex round-2 review): `DbTaskStore`'s guarantee
above was already airtight, because its whole `requireDependenciesSatisfied`
check plus the write run inside one synchronous `better-sqlite3` transaction
-- nothing else sharing that connection can interleave partway through.
`FsTaskStore`'s per-id lock, though, keyed the guard purely off the
candidate's id; a dependency has a *different* id and therefore a different
lock entry, so a direct write to that dependency through the same store
instance could still land between the guarded read and the candidate's
write. Of the two options the card allowed -- (a) lock the dependency ids
too, in one consistent order, or (b) refuse `requireDependenciesSatisfied`
outright on this backend -- **(a) was chosen**: `FsTaskStore`'s per-id lock
generalizes cleanly to a set of ids (`_withLocks`, in `fsTaskStore.js`),
and refusing the option would have broken the FS-backed contract tests
that already exercise `requireDependenciesSatisfied` successfully
(`test/taskStoreContract.js`). `update()` now locks the candidate id
together with every id in its `depends_on` list (deduped and sorted) before
running its guarded read-check-write; two concurrent guarded writes whose
dependency sets overlap in opposite orders both still complete, since
`_withLocks` captures and replaces every id's queue tail in a single
synchronous step rather than acquiring ids one at a time -- there is no
partial "hold one, wait on another" state for a deadlock to form in. See
`test/fsTaskStore.test.js`'s "FIX ROUND 5" describe block for both
regressions.

**The FS guard re-validates its own lock set before trusting it** (T-0384
FIX ROUND 6, Chat round-3 review): FIX ROUND 5's lock set was still chosen
from an UNLOCKED peek of `depends_on`, taken before any lock is acquired --
if `depends_on` itself changed between that peek and the lock actually
landing, the guard could lock yesterday's dependency and evaluate today's
real one without ever holding its lock. `FsTaskStore.update` now re-reads
`depends_on` fresh from INSIDE the lock it just acquired and compares it
against the ids it actually locked (`sameIdSet`); a mismatch drops the lock
and retries with the corrected set, bounded by `MAX_DEPENDENCY_LOCK_ATTEMPTS`
(5) -- a depends_on that changes on every single re-read is refused with a
new `DependencyLockSetUnstableError` rather than retried forever. This does
**not** depend on a caller-supplied `expected.depends_on`: the comparison is
always against a fresh read `update` takes itself, so
`requireDependenciesSatisfied: true` is safe on its own with no `expected`
at all -- the option chosen was (a) retry, not (b) refuse-on-this-backend,
since retrying converges in the ordinary case and the bound keeps the
pathological case from hanging. `DbTaskStore` needed no change: its whole
`requireDependenciesSatisfied` check plus the write already run inside one
synchronous transaction, so there is no separate "peek" step to go stale.
See `test/fsTaskStore.test.js`'s "FIX ROUND 6" describe block for the
interleaving regression (encoding Chat's exact reproduction), the
bounded-retry-exhaustion regression, and a no-deadlock regression for two
concurrent guarded writes whose dependency sets change mid-flight.

**A write-time refusal changes the run's exit code, not just its report**
(T-0384 FIX ROUND 3). `vetAndReady.js` exports three named exit codes:

| Code | Constant | When |
|---|---|---|
| `0` | `EXIT_CODE_OK` | A dry run, or an apply run where every candidate either wrote cleanly or was skipped at *selection* time (dependency, merged-work, held/superseded, approval, GPU/asset, cap) |
| `1` | `EXIT_CODE_BOARD_UNREACHABLE` | The board API could not be reached at all |
| `2` | `EXIT_CODE_WRITE_REFUSED` | (`--apply` only) at least one candidate was refused *at write time* -- its vetted fields changed after selection, or the server rejected a stale write |

Before this, every run that reached the task fetch returned `0`, including
an apply run where every single candidate was refused at write time -- the
same "reports success and exits 0" shape Codex's P2 #1 objected to on the
write path itself, just moved to the exit code. A dry run and an ordinary
selection-time skip are not write-time events and always exit `0`, so the
nightly job stays a green systemd unit when it skips cards (the job runs
`vetAndReady.sh`, which passes `--apply`, so it is not a dry run); see `board-vet-and-ready.service`'s own comment and
`vetAndReady.sh`'s header comment for the same table.

Every run prints its full decision table to stdout (captured by
`journalctl --user -u board-vet-and-ready.service`, since
systemd captures a oneshot unit's own stdout automatically -- `vetAndReady.sh`
does not redirect it away) and also writes it to
`$BOARD_VET_LOG_DIR/latest.md` (default
`~/.local/state/board-vet-and-ready/latest.md`), plus a one-line-per-run
`history.log` in the same directory, so an operator can read the last run
without needing `journalctl` at all.

### Environment variables (`vetAndReady.js`)

| Variable | Default |
|---|---|
| `BOARD_BASE_URL` | `http://127.0.0.1:${BOARD_PORT:-4173}` |
| `BOARD_PORT` | `4173` |
| `BOARD_REPO_ROOT` | the repo checkout `ops/vetAndReady.js` itself resolves from |
| `BOARD_VET_BASE_BRANCH` | `develop` (the branch rule 2's `git log --grep` runs against) |
| `BOARD_VET_READY_CAP` | `4` (may only lower this; a larger value clamps back down to 4) |
| `BOARD_VET_LOG_DIR` | `~/.local/state/board-vet-and-ready` |

### Live dry run (T-0384 acceptance evidence)

`node ops/vetAndReady.js` (no `--apply`) against the actual live board at
`127.0.0.1:4173`, re-run after FIX ROUND 4, 2026-09-19T09:52:12.351Z:

```
# Board vet-and-ready run -- 2026-09-19T09:52:12.351Z

Poller state: enabled=true, interval=30m, usageMax=0.8

Eligible-at-all: 3 card(s) (status=backlog, agent=infra, deliverable_type=code, requires_approval=false)
Readied: 0 (cap 4)
Skipped: 3

## Skipped
- T-0362 "Freeze the motion-gate thresholds against the first approved compositor walk and the negative-control battery (DL-31)" [P1] skipped -- 1-dependency: unmet dependency: T-0338 is backlog ([{"id":"T-0338","status":"backlog"}])
- T-0371 "WIP gate T-E: one shared GPU lease across every audited GPU submission path, with owner + crash reconciliation" [P2] skipped -- 3-superseded: acceptance may be self-contradicted or superseded -- body contains marker(s): HELD (HELD)
- T-0372 "WIP gate T-F: drain mode with oversized-card detection and bounded, aged waiting" [P2] skipped -- 3-superseded: acceptance may be self-contradicted or superseded -- body contains marker(s): HELD (HELD)

## Apply
Dry run (default) -- nothing was written. Pass --apply to PATCH status: ready on the readied cards above.
```

Confirmed it wrote nothing: `GET /api/tasks/T-0362`, `GET /api/tasks/T-0371`
and `GET /api/tasks/T-0372` all still read `status: "backlog"` immediately
after this run, and `git status --porcelain` was unchanged.

This table differs from the AC10/AC13 fix-round evidence only in that
T-0385 (a card that has since left backlog) no longer appears -- T-0362 and
T-0371/T-0372 are unchanged, skipped for the same reasons (rule 1's unmet
T-0338 dependency, rule 3's `HELD` markers respectively). Nothing in FIX
ROUND 4 changes selection-time behaviour on any of these three cards; its
two fixes (comparing against the original vetted snapshot, enforcing
dependency status atomically) only ever bite at write time, and this run
never reaches a write.

#### Fix round (Codex review 2026-09-18, PR #396) -- re-verification status

The four original findings (case-insensitive markers, mechanical
merged-work path evidence, pre-write revalidation + a server-enforced write
condition, a hard 4-card cap) were fixed with failing-test-first commits and
verified against Codex's own `vetting-probes.mjs` and `merged-work-probe.mjs`,
repointed at this worktree and re-run directly: all three body-marker
variants skip, the concurrent-status-change probe performs zero writes, and
the merged-work probe (develop already has `feature.js` implementing the
card's whole acceptance, committed without the card id) skips instead of
readying. The `BOARD_VET_READY_CAP=10` cap override reports an effective cap
of 4 with exactly 4 readied when run against candidates that carry
mechanical acceptance evidence (a checkable, unmerged path) -- Codex's own
probe fixture uses a path-less prose body, which the AC10 fix below now
correctly skips as uncertain before it ever reaches the cap step; re-run
with a checkable path (`## Acceptance\n\n- [ ] Add \`src/lib/pollerEndpoint.js\`.`)
it selects exactly 4 of 6 candidates, confirming the cap itself is intact.

#### AC10/AC13 fix round (reviewer FAIL round, 2026-09-18)

Two criteria failed in the prior validation: (1) `mergedWorkCheck` still
returned `ok: true` whenever a card's acceptance section named no checkable
path at all, clearing it on nothing but an absent card-id git hit -- fixed
so that case now returns skip-as-uncertain instead (see `mergedWorkCheck`
in `src/lib/vetAndReady.js`, and the rule-2 description above). Fixing this
surfaced a second, real bug: `ACCEPTANCE_SECTION_RE`'s `m`-flag `$` anchor
matched at the first blank line after the `## Acceptance` heading -- this
repo's own house style -- so `extractAcceptancePaths` silently returned `[]`
for virtually every real card regardless of content; also fixed, with its
own failing-test-first regression. (2) This "Live dry run" evidence block
above was stale from a session where the board was unreachable; it is now
the fresh 2026-09-18T13:05:13.271Z run captured above, confirmed to have
written nothing.

The full board suite (`npx vitest run`, 200 files / 3825 tests) and
`npm run lint` are green on the head that includes both fixes.

#### FIX ROUND 4 (Codex review 2026-09-19, head 8e44e923)

Two new P2 write-safety gaps, both closed with failing-test-first regressions
against a real HTTP server + a real (in-memory) `DbTaskStore`, not mocks:

1. A candidate's acceptance/body changing to a DIFFERENT, still eligible-
   looking value (no Held marker) between selection and its own pre-write
   re-fetch previously sailed through untouched -- `revalidateCandidate`
   only ever re-checked the fresh snapshot against itself. Closed by
   `findChangedVettedFields`, and by anchoring the server-side
   `X-Board-Expected-Fields` precondition to the ORIGINAL vetted snapshot
   instead of the fresh one.
2. A dependency regressing out of `done`/`retired` immediately before the
   PATCH landed was invisible to both the client-side re-check (a plain GET,
   already completed by then) and the server-side fingerprint (which only
   ever carried dependency *ids*, not their statuses). Closed by
   `DependencyNotSatisfiedError` / `findUnsatisfiedDependencies`
   (`src/lib/taskStore.js`) and a new opt-in `requireDependenciesSatisfied`
   store option, checked inside `DbTaskStore`'s transaction and
   `FsTaskStore`'s per-id lock, surfaced via a new
   `X-Board-Require-Dependencies-Satisfied` header this job always sends.

Codex's `vetting-probe.mjs` for this round is mirrored at
`/home/dennieseth/codex-2026-09-19/`, which is outside this worktree and not
reachable from this sandbox (a hard filesystem boundary, not a permission
prompt -- confirmed via `ls`). Per the card's own fallback, the four new real-HTTP-server + real-`DbTaskStore`
regressions in `test/ops/vetAndReady.test.js` stand in for it: P2 #1
reproduced both as a single candidate and as a later candidate changing
while an earlier one's write is in flight; P2 #2 reproduced as a dependency
regressing immediately before the PATCH, plus its "still satisfied"
complement.
Board suite: 203 files / 3906 tests passing (one flake unrelated to this
diff, see the FIX ROUND 4 fix commit message); `npm run lint` clean.

#### FIX ROUND 5 (Codex round-2 review 2026-09-19, head 6677455)

One remaining P2, FS-only: `FsTaskStore.update`'s `requireDependenciesSatisfied`
check ran under a lock keyed only to the candidate's own id, so a direct
write to a dependency id (a different lock entry) through the same store
instance could still interleave with the guarded read-check-write. The DB
path was already closed (see the "FS lock now also covers dependency ids"
paragraph above for the full writeup and the chosen fix -- option (a), lock
ordering, over (b), refusing the option on this backend).

Codex's `fs-dependency-probe.mjs` and `vetting-probe.mjs` for this round are
mirrored at `/home/dennieseth/codex-2026-09-19-r2/`, which is outside this
worktree and not reachable from this sandbox (a hard filesystem boundary,
not a permission prompt -- confirmed via `ls` refusal). Per the card's own
fallback, the two new regressions in `test/fsTaskStore.test.js`'s "FIX ROUND
5" describe block stand in for them: a concurrent write to a locked
dependency now blocks until the guarded ready update lands, and two
concurrent guarded writes with opposite-order dependency sets both complete
without deadlock.

Board suite: 203 files / 3908 tests passing (the same one load-dependent
flake as FIX ROUND 4, `test/runner/cardLaunch.test.js:915`, unrelated to
this diff -- 72/72 green when that file runs alone); `npm run lint` clean.

#### FIX ROUND 6 (Chat round-3 review 2026-09-19, head bf4449c)

One remaining P2: FIX ROUND 5's dependency-lock fix chose which ids to lock
from an UNLOCKED peek of `depends_on`, taken before `_withLocks` is even
called. If `depends_on` itself changed in the gap between that peek and lock
acquisition, the guard could lock the WRONG dependency (yesterday's) and
evaluate the real one (today's) without ever holding its lock -- a narrower,
same-instance version of the FIX ROUND 5 gap, not the accepted
cross-process/per-instance limitation. See the "FS guard re-validates its
own lock set" paragraph above for the full writeup and the chosen fix
(option (a): re-read `depends_on` inside the lock and retry with a corrected
set, bounded).

Chat's `fs-changed-dependency-probe.mjs`, mirrored at
`/home/dennieseth/codex-2026-09-19-r3/`, is outside this worktree and not
reachable from this sandbox (a hard filesystem boundary, not a permission
prompt -- `ls` on that path is refused: "may only list files in the allowed
working directories for this session"). Per the card's own fallback, the
new "FIX ROUND 6" describe block in `test/fsTaskStore.test.js` stands in for
it: the exact 5-step interleaving Chat described (stale peek locks T-9002,
a competing write retargets `depends_on` to T-9003, the guard must not
evaluate/write against T-9003 without holding its lock -- the competing
write to T-9003 is proven to queue behind the guard's corrected lock
instead of racing it), plus a bounded-retry-exhaustion regression
(`depends_on` changing on every re-read refuses with
`DependencyLockSetUnstableError` rather than hanging) and a no-deadlock
regression for two concurrent guarded writes whose dependency sets change
mid-flight.

Board suite: 203 files / 3916 tests passing, no flake this run; `npm run
lint` clean.

### Installing (not done by this card, on purpose)

This card's acceptance was the script, its tests, and these committed unit
files -- **not** a live, enabled timer. The installation has happened since:
`board-vet-and-ready.timer` is installed and enabled (seen on the live machine
on 31 December 2026, when it had run that day). The external
`nightly-infra-prep` scheduled task stayed enabled until this WSL timer was
proven; installing was a separate, later, human step, and the commands stay:

```sh
cp tools/board/ops/vetAndReady.sh ~/.local/bin/board-vet-and-ready.sh
chmod +x ~/.local/bin/board-vet-and-ready.sh
cp tools/board/ops/systemd/board-vet-and-ready.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now board-vet-and-ready.timer
```

Check the last run with `systemctl --user status board-vet-and-ready.service`,
`journalctl --user -u board-vet-and-ready.service`, or by reading
`~/.local/state/board-vet-and-ready/latest.md` directly.

## Quiet hours (T-0485)

The board starts no agent work between 00:00 and 10:00 Europe/Budapest (see
`docs/board-invariants.md` RUN-6). This is in-process, not a timer: no systemd
unit changes.

- **The 01:00 `board-vet-and-ready` job stays at 01:00.** It calls no model and
  only sets cards to `ready`. The cards it readies wait for the first auto-launch
  tick after 10:00.
- **Change or disable the window** with `BOARD_QUIET_HOURS` in the board
  service's environment (the systemd drop-in): `00:00-10:00` is the default,
  `HH:MM-HH:MM` sets another window (it may cross midnight), `off` disables it.
  A malformed value logs one warning and uses the default, never "no quiet
  hours". Restart the board service after changing it.
- **See it:** `GET /api/poller` shows `lastResult.reason` (for example
  `quiet hours until 2026-12-28 10:00 Europe/Budapest`); the journal has the same
  line, plus a line per card skipped because its first attempt would end past
  midnight.
- **The Run button is exempt.** A person pressed it, so a manual run is neither
  refused nor stopped; it logs that it is running in quiet hours.

## Per-run memory limit (T-0486)

On 2026-12-27 a test in a T-0480 run used all 32 GB of WSL memory; the kernel
killed a process in the board's cgroup and systemd stopped the whole unit
(`OOMPolicy=stop`). Now each agent child starts in its own scope:
`systemd-run --user --scope --quiet --collect --property=MemoryMax=20G
--property=OOMPolicy=continue env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS
claude ...`. The scope and `env` each exec the next command in place, so the
recorded pid and the process-group kill of a run without a scope behave as
before; the orphan reaper now works through the recorded scope (see "The orphan
reaper and the scope" below). Only
`systemd-run` gets `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`; `env -u`
removes them, so the agent and its tools are not handed the user session. This is
no hard barrier: a process of the same Linux user can still find the session
(for example through `/run/user/<uid>/bus`).

- **The limit** is `BOARD_RUN_MEMORY_MAX` in the board service's environment
  (the systemd drop-in): default `20G`; any systemd size (`512M`, `8G`, `50%`).
  `off` starts children exactly as before. A malformed value (including zero in
  any unit, and a percentage above 100) logs one warning and uses `20G`. Restart the board service after changing it.
- **Without `systemd-run` or a user session** (CI, no `XDG_RUNTIME_DIR`), children
  start unscoped and the board logs once: `agent runs have no memory limit`.
- **Stopping the board** stops every active child itself (they no longer share
  the unit's cgroup). From the first moment of shutdown no new child starts,
  then the board waits (up to 10 s) until every child and its process group
  are gone, with SIGKILL to the group after the grace period.
- **Stopping a run (T-0527):** each scope has a unique name,
  `assembled-run-<card>-<random>.scope` (`--unit=`), known before `claude`
  starts. A cancel, a timeout, a shutdown and the leftovers of a finished run
  send SIGTERM, then SIGKILL after the grace period, with
  `systemctl --user kill --signal=… --kill-whom=all <unit>` (`runScope.js`,
  `stopRunScope`). Only that run's processes are in the scope, so no other
  program can be hit, and a child that started a process group of its own is
  reached too. A scope that no longer exists is "gone" and nothing is done. A
  `systemctl` call that fails or hangs is logged once, with the run's name, and
  is cut off after 3 s. Whatever part of the runner first sees a run is gone
  marks it, and none of `kill()`, the end-of-run cleanup or the limit of
  `stopAll()` signals it afterwards.
- **A stop while the scope is still being made.** Right after the spawn systemd
  does not know the unit yet. While the leader lives, "not loaded" therefore
  means "not yet", never "gone": the live leader's own group gets the signal
  and the escalation goes on. "Gone" counts only for a question asked after
  the leader ended; an answer that was still on its way is asked again.
  `ESRCH` from the group never marks a run with a scope as gone.
- **When a scope is gone:** `systemctl --user show` of `LoadState`,
  `ActiveState` and `ControlGroup` says so only for `not-found`, or `inactive`
  / `failed` with an empty `ControlGroup`. `deactivating`, `failed` with a
  control group and an unreadable answer all go on. A kill answer means "gone"
  only if it says of exactly this unit that it is not loaded or not found
  (`systemctl` runs with `LC_ALL=C`); exit code 5 alone does not.
- **What is left, without a scope:** a run started without `systemd-run`
  (CI, no user session) is still stopped by process group number, with the
  shared "gone" mark. Such a run is not fully safe: if its group ends and Linux
  gives the number to another group before the board looks again, the board can
  take that group for the run's and signal it. It normally looks every 50 ms, but a
  busy board can take longer. A run in a scope does not have this gap.
- **The orphan reaper and the scope (T-0525):** the run state
  (`tasks/.runs/<card>.runstate.json`) records the scope of the current phase,
  at the start of each phase and in every heartbeat; a new phase replaces it, and
  a heartbeat of an older phase or one queued before the end of the run writes
  nothing. The file is written whole (rename), never partly. The reaper then:
  - counts a living recorded pid only if it is in that scope
    (`listScopeProcesses`, 3 s limit). If the scope cannot be read, the run is
    neither taken over nor signalled; a fresh heartbeat or log still defers it.
    Once both are stale the reaper keeps looking for 10 s, counted from the start
    of the first look and with no call begun after it, and only if the scope
    stays unreadable the card is blocked with a note that names the scope.
  - stops a scope that is still there when `claude` is dead (SIGTERM, then SIGKILL
    after the grace period, whether or not `claude` is alive) before it blocks the
    card. Only `isScopeActive() === false` counts as ended; a sent signal, `null`
    or a failed call does not. If the scope cannot be shown to have ended, the
    card is blocked with a note naming the scope and the processes it could list
    (or saying the list could not be read). Stop those by hand first.
  - uses the scope of the phase it found dead or wedged, and gives the clean-up up
    (looking again next sweep) if the recorded phase has changed. It checks
    again, right before it changes the card, that the orchestrator does not own it.
  - for a wedged run that the orchestrator owns, stops the scope and leaves the
    status to the orchestrator, as before. A wedged run that the reaper took over
    after a restart has no orchestrator: the reaper stops it and blocks the card.
  - **sends no signal to a run without a recorded scope** (started without
    `systemd-run`, or a run state from before T-0525). Such a run is only reported:
    when it is due to be ended the card is blocked with a note naming the recorded
    pid and saying its processes could not safely be stopped.
  - writes a card only as it read it (`expected`: status and body). If the card was
    changed meanwhile, it reads it again, at most three times, then leaves it to the
    next sweep. From the start of the clean-up until that write the card counts as
    active, so no run can start on it. The reaper's view of the store therefore
    refuses only cards the orchestrator owns, not those the reaper took over.
  - keeps looking at a run it took over whose card somebody moved, until that run is
    over. The card keeps its status, except that `ready` becomes `blocked` with a
    note when the run cannot be shown to have ended; in every other status the card
    gets the note alone. After a restart it also looks at a card in another status
    whose run record still names a scope.
- **Two stops at once:** a second `stopAll()` joins the one under way. There is
  one set of signals and one time limit, the first call's. After it the board
  starts no further signal; one already handed to systemd may still arrive.
- **Recognise a run that hit the limit:** the reliable sign is the scope's
  out-of-memory line in the journal: `journalctl --user | grep -i oom` shows
  `assembled-run-<card>-<random>.scope: A process of this unit has been killed by the OOM killer`.
  Usually a tool process is killed and `claude` goes on, so the run may not end
  at all. When `claude` itself is killed, the board reports the run as ended by
  `signal SIGKILL`. The board stays up either way. `systemd-cgls` lists live
  scopes as `assembled-run-<card>-<random>.scope`.

## Scheduled approval-snapshot publication (T-0434, T-0520, T-0521)

The board keeps its approval record in a database CI cannot reach, so every four hours a timer on the
board host publishes a snapshot of it. `board-ledger-export.sh` runs `npm run export:ledger:scheduled`
(`ops/exportApprovalLedgerScheduled.js`), which publishes the snapshot to the data branch
`board/approval-data` (`ops/publishApprovalSnapshot.js`, below). Decisions: DL-37, and the project
decision of 29 December 2026 to end the pushes of the list to develop.

**What reads it (T-0521).** CI's `ci-approval-provenance-drift` fetches `board/approval-data` from this
repository, works out the head's commit SHA once, and reads the snapshot and its parent only by those
two SHAs, so a publication during the job changes nothing. A file of the same name in a pull request is
never read. The job's log gives the snapshot's full commit SHA, its parent, its date, its age and its
number of cards (`unavailable` for what could not be read), and the job fails when the snapshot is
missing, not valid JSON or refused by `approvalLedgerProblems`, dated in the future, older than 24
hours, or incomplete (`card_count` does not match, or a card of the parent's snapshot is in neither
`cards` nor `removed_ids`). It never falls back to another copy. `scripts/checkApproval.js` without
the board uses the snapshot a plain `git fetch` last left in `origin/board/approval-data`, with its
5-minute freshness rule; with none it answers "could not be verified", never approved. The board's own
watch (T-0505, below) reads the same branch. The invariants are in
[docs/design/approval-ledger-invariants.md](../../../docs/design/approval-ledger-invariants.md).

**Nothing is pushed to develop.** The copy of the ledger on develop is unused since T-0521, is no
longer refreshed, and is deleted by T-0547. Nothing in the code reads or writes it: a card's PASS neither
restores nor refreshes a ledger on any branch, and `scripts/exportApprovalLedger.js` needs an output
path and writes nowhere by default.

**An open branch that still has the old file.** Once T-0547 has deleted it, a branch that never changed
the ledger merges cleanly with develop: git takes develop's deletion. A branch that did change it (an old
PASS refresh, or a hand edit) gets a modify/delete conflict on `tools/board/approval-ledger.json`.
Accept the deletion: `git rm tools/board/approval-ledger.json`, then commit the merge. Do not regenerate the file.

### Installing

Same posture as `board-vet-and-ready.timer`: this card's acceptance was the
script, its tests, and these committed unit files -- not a live, enabled
timer on the actual box. The installation has happened since:
`board-ledger-export.timer` is installed and enabled (seen on the live machine
on 31 December 2026; it ran at 16:00 that day). Installing was a separate,
later, human step, and the commands stay:

```sh
cp tools/board/ops/board-ledger-export.sh ~/.local/bin/board-ledger-export.sh
chmod +x ~/.local/bin/board-ledger-export.sh
cp tools/board/ops/systemd/board-ledger-export.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now board-ledger-export.timer
```

Check the last run with `systemctl --user status
board-ledger-export.service`, `journalctl --user -u
board-ledger-export.service`, or by reading
`~/.local/state/board-ledger-export/history.log` directly (one line per run).

### Alerts when the snapshot gets old or the publication stops (T-0505, T-0521)

A stopped timer or a broken script cannot report itself, so the **board server** watches
(`src/runner/approvalLedgerWatch.js`, started from `boardServer.js`). It uses none of the timer, the
service or the export script. It checks once after it starts and then once an hour; it only reads
`approval-ledger.json` on `origin/board/approval-data` (after a `git fetch` of that branch; develop is never read) and the job's
`history.log` under `BOARD_LEDGER_EXPORT_LOG_DIR` (default `~/.local/state/board-ledger-export`).
Set `BOARD_LEDGER_WATCH=off` to disable it.

Every run publishes, so a healthy snapshot is a little over 4h old at most while the PC is on. Two
alerts, one card for `dispatch` (marker `<!-- approval-ledger-watch -->`):

| Alert | Fires when | Meaning |
|---|---|---|
| **Snapshot too old** | the snapshot on `origin/board/approval-data` is older than 18h, or is missing, unreadable, dated in the future, or refused by the same check CI uses (`checkSnapshotCommit`: the list, `card_count`, `removed_ids`, the parent's cards), or the branch is gone from origin | CI refuses at 24h; the card gives the age and that time, or the reason the snapshot was refused |
| **Missed runs** | the last run in `history.log` is more than 9h ago (two missed runs), or the log is missing and the board has been up over 9h | the timer or script has stopped |

- Each check is **good, bad or unknown**. One bad result raises the alert; the card is retired only
  when both are good. So a board restart while the job is stopped keeps an open alert open and makes
  no second one. Unknown covers the first hour after the board starts, a missing log before 9h of
  uptime, and a job log that cannot be read (logged; the card then says the job's result was
  unavailable). An old ledger still raises the alert whatever the log does.
- The missed-runs check starts an hour after the board starts, so a run the timer catches up after
  the PC was off can finish first. The same hour is waited again after sleep, when more than two
  hours lie between two checks; the ledger's age is still checked then, and an open alert stays. A
  missing log still counts from the board's start, not from the wake-up.
- A last run dated in the future is no proof of a run: the latest earlier entry counts, and with
  none the log counts as missing. A ledger dated in the future is called invalid on the card, which
  then gives no CI deadline.
- Only the board process that owns the database checks (the same ownership the reaper uses), so a
  second board process makes no second alert. The card is recognised by its marker as the first
  line, its own title and agent `dispatch`; another card that quotes the marker is left alone.
- The `git fetch` uses `--no-write-fetch-head`, so the live checkout's `FETCH_HEAD` is untouched. A
  failed fetch is logged at every check; the last known copy is still judged, and the card and the log say
  it was used only when there was one. A failed fetch never retires an open alert.
- **One failed refresh is not an alert.** While the ledger is under 18h old and the job is still
  running, a failed run makes no card; it stays visible as a failed service and in the log. If a card
  is made, it quotes the job's last result.
- If the fetch fails for any reason other than a missing branch, the last known copy of `origin/board/approval-data` is used and the card says so. If origin has no such branch, that is itself the alert reason.
- The card's title names the data branch. A card still open under the title it had before T-0521 (`LEGACY_ALERT_TITLES` in `approvalLedgerWatch.js`) is recognised as the watch's own: it is retired when both checks are good, and no second card is made.
- Only one card is open at a time. When both checks are good again the board retires it.
- A failed check is logged and never stops the board or a run; the next hour tries again.

**What to do:** `systemctl --user status board-ledger-export.timer board-ledger-export.service`,
`journalctl --user -u board-ledger-export.service -n 50`, and `history.log`; fix the cause (timer
stopped, DB unreachable, push refused), then run `npm run export:ledger:scheduled` in `tools/board`
to refresh now. The card retires itself within the hour.

### Publishing the snapshot to `board/approval-data` (T-0520)

Each timer run publishes the approval snapshot to the data branch `board/approval-data`. Since
T-0521 that is all it does, and that branch is the only source CI and the board's checks read. Code: `ops/publishApprovalSnapshot.js`, called from
`runScheduledExport` in `exportApprovalLedgerScheduled.js`. Decision: DL-37.

- **One branch.** The only ref the new code pushes to is `board/approval-data` (the exported constant
  `APPROVAL_DATA_BRANCH`). It has its own history, not develop's, and holds three files:
  `approval-ledger.json`, a short `README.md` saying the file is generated, and
  `.github/workflows/verify-approval-snapshot.yml`.
- **Append-only.** One new commit on top of origin's head per run, pushed plainly, also when no card
  changed (so the date stays fresh). A refused push is fetched and tried once more, then the job exits
  with an error. No force push, amend, history rewrite or branch deletion exists in the code.
- **The snapshot** is the ledger plus `card_count` and `removed_ids`. Nothing is published when the
  store returns no cards, when `approvalLedgerProblems` reports a problem (the exit error names it), or
  when the snapshot already on the branch cannot be read.
- **Every missing card is checked.** For each card in the previous snapshot and not in the new export,
  the job asks the task store for that card by id, separately from the export's list. Only a clear
  "does not exist" puts it in `removed_ids`. If the card exists, or the question fails, nothing is
  published.
- **Many deletions stop the job.** More than 5 cards gone since the previous snapshot publish nothing,
  even when each is confirmed deleted.
- **The checkout is not touched.** The job works in a temporary directory and removes it, also after a
  failure; the checkout is only asked for its remote URL.
- **The result.** A failed publication gives exit code 3 and the log says
  `publication to board/approval-data FAILED` with the reason. Nothing else is done in the run: no
  commit and no push to develop, and no git command in the checkout.
- **Each publication starts a check.** The workflow runs on a push to the branch with read-only
  permissions. It takes the snapshot from the triggering commit (`github.sha`), never the branch's
  current head; it compares it with its parent, taken from the raw commit (each card missing since the
  parent is in `removed_ids`, `card_count` matches, and a parent without a usable list fails the check; a
  shallow clone hides nothing) and runs develop's `checkApprovalProvenanceDrift.js` with
  `BOARD_APPROVAL_SNAPSHOT_SHA` set to that same commit, so it reads the triggering commit, not the head.
  A repair by hand of a broken list is possible: the check of the repair may fail, that of the next
  publication passes.

- **The first publication is made by hand.** The timer never creates the branch. While it does not
  exist, every run publishes nothing and writes a `WAITING for the first publication by hand` line with
  the command to use into the console output and `history.log`. That is not a failure (exit 0), and the
  line never says the publication is ok.
- **The old tree is never written to disk.** Each attempt fetches the branch, exports anew, and builds
  the new commit's tree from the three files alone (in a throw-away index), with the fetched commit as
  its parent. The old tree is not checked out, so a symlink on the branch cannot send a write outside
  the temporary directory. A snapshot file that is not a regular file counts as unreadable.
- **No secret in a message.** User names, passwords and tokens are removed from URLs before an error
  reaches a result, the console or a log file, for the publication.
- Snapshots are read and exported with a fixed 64 MB buffer, also in the workflow's check, which also
  rejects a repeated id in `removed_ids`.

**Publish by hand:** `npm run publish:approval-snapshot` in `tools/board` (same settings as the timer,
`BOARD_TASK_STORE` defaults to `db`).

**The first publication:** `npm run publish:approval-snapshot -- --first-publication` creates the
branch, with an empty `removed_ids`. With the flag and an existing branch it publishes nothing
(`branch-exists`); this is checked again on every attempt, so of two first publications at the same
time exactly one succeeds. A branch deleted between the fetch and the push is not covered: handling
it would need a forced push, which stays forbidden.

**The permission the first publication needs.** The push adds a workflow file
(`.github/workflows/verify-approval-snapshot.yml`). Over HTTPS with a classic token that needs the
`workflow` scope; with a fine-grained token it needs write access to workflows (the "Workflows"
permission). The board's checkout pushes over SSH, where this permission does not apply.

**Recover from an unreadable snapshot.** When the snapshot on the branch is unreadable (not JSON, not a
regular file, no cards list) the job publishes nothing and says so. Do not rewrite history: a person
fixes it with a new commit on top. Fetch the branch, restore `approval-ledger.json` from the last good
commit (`git show <good-commit>:approval-ledger.json`, see below) or write a valid snapshot, commit it
on top of the head and push it plainly. The workflow's check of that repairing commit may fail, because
its parent is unreadable; that is expected for this one commit. The next timer run reads the repaired
snapshot and carries on.

**After a deliberate bulk delete** (more than 5 cards removed on purpose), publish once with
`npm run publish:approval-snapshot -- --allow-bulk-deletions=<N>`, where `N` is the exact number of
cards that are gone. It still checks every card against the store, and refuses if the real number is
not `N`. The timer never uses it.

**Read an older snapshot:** `git fetch origin board/approval-data`, then
`git log FETCH_HEAD -- approval-ledger.json` to find the commit and
`git show <commit>:approval-ledger.json` to read it.

## Deploying changes

The copies under this directory are byte-identical snapshots of what is
currently live on the box (verified at commit time). Going forward, treat
this repo copy as the source of truth: make edits here, then copy the
changed file(s) out to `~/.local/bin/` or `~/.config/systemd/user/` and
`systemctl --user daemon-reload` (for unit changes) to deploy — don't edit
the on-box copies in place and let them drift from what's committed.

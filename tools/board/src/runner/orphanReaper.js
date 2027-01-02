import path from "node:path";
import { promises as fs } from "node:fs";
import { appendNote } from "./runOrchestrator.js";
import {
  readRunState,
  isRunLive,
  isRunWedged,
  isPidAlive,
  clearRunState,
  freshestRunLogMtimeForTask,
  recordedScope,
  isSameRecordedPhase,
  DEFAULT_HEARTBEAT_STALE_MS,
  DEFAULT_WEDGED_STALE_MS
} from "./runState.js";
import { stopRunScope, isScopeActive, listScopeProcesses, DEFAULT_TIMEOUT_MS as SCOPE_CALL_LIMIT_MS } from "./runScope.js";
import { hashBody, StaleWriteError } from "../lib/taskStore.js";
import * as gitOps from "./gitOps.js";

const ORPHAN_RECOVERY_DISABLE_VALUES = new Set(["0", "false", "off", "no"]);

/** Statuses a run passes through while a card is actively being worked -- anything found here with no live run behind it is orphaned. */
export const ORPHANABLE_STATUSES = new Set(["in-progress", "validation"]);

const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
/**
 * How long a card must have been sitting at in-progress/validation, unclaimed by the
 * orchestrator, before this module is willing to write its status.
 *
 * Raised from 15s to 90s on 2026-09-04 (T-0296). Against the 30s sweep interval, 15s bought a
 * launching card exactly ONE sweep of protection -- and the clock starts when the REAPER first
 * observes the card, not when its run began, so a card that reached in-progress just after a
 * sweep could be reaped on the next one. That is what happened to T-0302, twice:
 *
 *   16:45:47.898  status -> in-progress
 *   16:46:22.140  status + body -> blocked + "Recovered"      (34s later, one sweep)
 *
 * ...while the run was in fact healthy -- at 16:51 its pid was alive, its runstate heartbeat had
 * been refreshed 2s earlier, and its log had grown to 662 KB. The card read `blocked` throughout.
 *
 * 90s spans three sweeps, which comfortably covers the window between `activeCardIds.add` and a
 * run's liveness markers existing on disk (the first runstate heartbeat carries `pid: null` until
 * a child is actually spawned, and no run log exists at all until the first phase starts). It
 * costs nothing in the case this module exists for: a restart survivor has been abandoned for far
 * longer than 90s by the time anyone looks.
 */
const DEFAULT_GRACE_MS = 90_000;

const RECOVERY_NOTE_TEXT =
  "run did not complete (board restarted or process ended before a verdict); reset to blocked for re-run.";

const WEDGED_NOTE_TEXT =
  "run's process was alive but its log stopped growing (wedged/hung subprocess, e.g. a headless " +
  "test that never exited); its scope was stopped, reset to blocked for re-run.";

/**
 * T-0525: how long the reaper waits for a scope to end after SIGTERM, then after SIGKILL. The limits
 * include the time of every systemd call made in them, the first one too. One look before and one
 * list of what is left after them come on top, each with its own limit.
 */
const DEFAULT_STOP_GRACE_MS = 10_000;
const DEFAULT_STOP_LIMIT_MS = 10_000;
const DEFAULT_STOP_POLL_MS = 500;
/** How often a card that changes under the reaper is read again before the next sweep takes over. */
const RELEASE_ATTEMPTS = 3;

function unsafeToStopNote(state) {
  const pid = typeof state?.pid === "number" ? `recorded process id ${state.pid}` : "no recorded process id";
  return `no scope was recorded for this run (${pid}), so its processes could not safely be stopped and none was signalled.`;
}

function unverifiedNote(state, scope) {
  return (
    `run's recorded process id ${state.pid} is alive, but it could not be established whether it is in scope ` +
    `${scope.unit} (the scope could not be read) and the run has shown no sign of life; nothing was signalled, ` +
    "reset to blocked. Check for leftover processes before starting this card again."
  );
}

/** AUTO_RECOVER_ORPHANED_RUNS env var: default ON; set to "0"/"false"/"off"/"no" (any case) to disable orphan recovery. */
export function orphanRecoveryEnabledFromEnv() {
  return !ORPHAN_RECOVERY_DISABLE_VALUES.has((process.env.AUTO_RECOVER_ORPHANED_RUNS ?? "").toLowerCase());
}

/**
 * Commits the reaped card file to repoRoot, the same way runOrchestrator.js's
 * `_updateAndBroadcast` does (see its docstring) -- recovery is just another in-run status
 * write, so it left the same dirty-tree trail that broke the Done-triggered `pullDevelop`.
 * Opt-in via `repoRoot`/`tasksDir`: omitting them disables committing entirely, matching
 * httpApi.js's `if (repoRoot && tasksDir && ...)` guard. Best-effort -- a commit failure
 * must never undo the reap itself, so it's caught and logged. In db mode (`taskStoreKind ===
 * "db"`) this is always a no-op -- there is no tasks/*.md file to commit, the reap above already
 * wrote the recovery directly to the DB.
 */
async function commitReapedCard({ taskId, repoRoot, tasksDir, git, taskStoreKind }) {
  if (taskStoreKind === "db" || !repoRoot || !tasksDir || !git.autoCommitCardsOnCreateFromEnv()) return;
  try {
    const relativePath = path.relative(repoRoot, path.join(tasksDir, `${taskId}.md`));
    await git.commitTaskFile({
      repoRoot,
      filePath: relativePath,
      message: `chore(board): update card ${taskId} (status, body)`
    });
  } catch (err) {
    console.warn(`Board: failed to commit orphan recovery for ${taskId} (leaving it untracked):`, err.message);
  }
}

/**
 * Formats a reap decision's inputs for the journal -- see gatherDiagnostics. Module-level rather
 * than closed over inside createOrphanReaper, because `reapCard` is module-level and is now the
 * single place a reap line is emitted. Pure: depends only on its argument.
 */
function describeRunStatus(diagnostics) {
  if (!diagnostics) return "no runstate recorded";
  const { pid, pidAlive, logAgeMs, heartbeatAgeMs } = diagnostics;
  const fmt = (ms) => (ms === null ? "n/a" : `${Math.round(ms)}ms`);
  return `pid=${pid ?? "n/a"} pidAlive=${pidAlive ?? "n/a"} logAge=${fmt(logAgeMs)} heartbeatAge=${fmt(heartbeatAgeMs)}`;
}

async function reapCard(
  store,
  hub,
  task,
  { repoRoot, tasksDir, git, taskStoreKind },
  noteText = RECOVERY_NOTE_TEXT,
  { status = "blocked", logger = console, verdict = null, diagnostics = null, runsDir = null, clearRunStateFn = null } = {}
) {
  // Fix-plan item #2 (docs/reviews/2026-09-03-run-lifecycle-state-management.md): every reap
  // emits exactly one canonical line, from the single place a reap can happen, so no future call
  // site can add a silent path. Reaps were previously logged only at the call sites; on
  // 2026-09-03 eight fired against live runs and the journal recorded none of them, which is why
  // the defect went undiagnosed for a day and why T-0289 settled on the wrong root cause. A reap
  // rewrites a human-visible card -- it is never allowed to be silent.
  // Only onto the card as it was read: an edit or a move made since is never overwritten.
  const updated = await store.update(
    task.id,
    { status, body: appendNote(task.body, "Recovered", noteText) },
    { expected: { status: task.status, bodyHash: hashBody(task.body) } }
  );
  logger.log(
    `orphan-reaper: reaped card ${task.id} (was ${task.status}) -- verdict=${verdict ?? "n/a"} ` +
      `[${describeRunStatus(diagnostics)}]`
  );
  // Fix-plan item #7 (docs/reviews/2026-09-03-run-lifecycle-state-management.md): a reap is a
  // verdict that this run is over, so the record describing it must not survive. Left in place it
  // becomes a stale dead-pid runstate that every later liveness check has to reason about -- the
  // leftover-runstate class, e.g. the T-0243 record that outlived its run by hours.
  // runOrchestrator.js clears its own on the way out of runCard(); this covers the runs that
  // ended without a runCard() left to do it (crash, kill, board restart), which are precisely the
  // runs the reaper exists for. Best-effort: clearRunState never throws.
  if (clearRunStateFn) await clearRunStateFn({ runsDir, taskId: task.id });
  hub.broadcast({ type: "changed", id: task.id, task: updated });
  await commitReapedCard({ taskId: task.id, repoRoot, tasksDir, git, taskStoreKind });
  return updated;
}

/**
 * Backstop for runs that end without a clean status transition -- a crashed
 * reviewer, a killed process, or the board restarting mid-run all leave a
 * card stuck at `in-progress`/`validation` forever with nothing left alive
 * to move it. Two entry points cover the two ways that happens:
 *
 * - `reapOnStartup`: a fresh process has zero active runs *in memory* by
 *   definition, so `activeCardIds` alone can't tell a genuinely-dead run
 *   from one whose `claude` child process (spawned `detached: true`,
 *   see claudeCliRunner.js) survived a board restart -- that child is not
 *   in this process's process group, so it keeps running with the same
 *   pid across the restart. Before reaping, check `runState.js`'s
 *   persisted `{pid, runLogPath}` for the card: a
 *   live pid (`isPidAlive`) means the run is genuinely still going, so the
 *   card is left at its current status and re-adopted into `activeCardIds`
 *   instead of being reset. Only a card with no evidence of a live process
 *   is reaped, immediately, no grace window needed.
 * - `sweepOnce` (run on an interval via `start`/`stop`): covers a process
 *   crashing while the board itself stays up. A card only reaches
 *   `in-progress`/`validation` after `RunOrchestrator.runCard` has already
 *   added it to `activeCardIds` (see runOrchestrator.js), so a card in one
 *   of those statuses but absent from `activeCardIds` has no *tracked* live
 *   run behind it. The grace window (tracked per-card via `orphanSince`)
 *   exists as a safety margin against sweep-tick timing; once it elapses,
 *   the same pid/heartbeat liveness check as `reapOnStartup` runs before
 *   actually reaping, so a card whose process survived independently of
 *   this process's bookkeeping (the same restart scenario) is re-adopted
 *   rather than reaped.
 *
 * Recovery only ever changes `status` (+ appends a note) -- branches,
 * worktrees, and everything else the card carries are left untouched so the
 * existing re-run-continues path can pick the card back up.
 */
export function createOrphanReaper({
  store,
  hub,
  activeCardIds,
  // Called after a sweep that released the last active card, like the orchestrator's own onIdle.
  onIdle = () => {},
  enabled = orphanRecoveryEnabledFromEnv(),
  // Cross-process ownership (boardOwnership.js). Defaults true so every existing caller and test
  // is unaffected; boardServer.js passes the real answer. A non-owner reaper is inert -- it never
  // sweeps and never reaps -- because a process that does not own the board cannot tell a live
  // run from a dead one: it reads a different runs directory and an empty activeCardIds.
  owned = true,
  graceMs = DEFAULT_GRACE_MS,
  intervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  now = () => Date.now(),
  logger = console,
  runsDir = null,
  heartbeatStaleMs = DEFAULT_HEARTBEAT_STALE_MS,
  wedgedStaleMs = DEFAULT_WEDGED_STALE_MS,
  isPidAliveFn = isPidAlive,
  readRunStateFn = readRunState,
  isRunLiveFn = isRunLive,
  isRunWedgedFn = isRunWedged,
  stopRunScopeFn = stopRunScope,
  isScopeActiveFn = isScopeActive,
  listScopeProcessesFn = listScopeProcesses,
  delayFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  stopGraceMs = DEFAULT_STOP_GRACE_MS,
  stopLimitMs = DEFAULT_STOP_LIMIT_MS,
  stopPollMs = DEFAULT_STOP_POLL_MS,
  clearRunStateFn = clearRunState,
  freshestRunLogMtimeForTaskFn = freshestRunLogMtimeForTask,
  statFn = fs.stat,
  readdirFn = fs.readdir,
  repoRoot = null,
  tasksDir = null,
  git = gitOps,
  taskStoreKind = "fs"
}) {
  const orphanSince = new Map();
  // Cards added to activeCardIds by *this* module's own readopt() -- as opposed to a genuine
  // runCard() span (runOrchestrator.js) tracking a card it spawned itself. The distinction matters
  // for the sweepOnce "dead" backstop below (see its own comment): a readopted card has no other
  // path back out of activeCardIds if its run later dies, so this module must be the one to notice.
  // A runCard()-tracked card already has that path (runOrchestrator.js's own activeCardIds.delete)
  // and must be left alone here even during a transient stale-runstate window between phases.
  const readoptedCardIds = new Set();
  // What a clean-up found for a card that was moved meanwhile: { state, note }, for releaseMovedCards
  // in the same sweep, so that nothing is stopped twice.
  const cleanedUp = new Map();
  let releasedAny = false;
  let timer = null;
  let disabledOwnershipLogged = false;

  /**
   * A process that does not own this board must never reap: its `activeCardIds` is empty and its
   * runs directory is not the live one, so every liveness signal it can read is meaningless --
   * it would verdict healthy runs "dead". Said once per entry point rather than per sweep, so the
   * refusal is visible without flooding the journal every 30s.
   */
  function reapingAllowed(where) {
    if (owned) return true;
    if (!disabledOwnershipLogged) {
      disabledOwnershipLogged = true;
      logger.log(
        `orphan-reaper: DISABLED (${where}) -- this process does not own the board database. ` +
          `Another live board process owns it; only the owner may reap. See boardOwnership.js.`
      );
    }
    return false;
  }

  /**
   * Fix-plan item #1 (docs/reviews/2026-09-03-run-lifecycle-state-management.md): the
   * orchestrator's in-memory `activeCardIds` (shared by reference -- see boardServer.js) is the
   * authority on whether a run is live. It is exact, where this module's pid/log-mtime inference
   * is lossy and goes stale by design during the normal gap between phases. A card the
   * orchestrator owns therefore has its status written by the orchestrator alone.
   *
   * "Owns" deliberately excludes cards THIS module readopted: those entered `activeCardIds` via
   * `readopt()` below and have no other exit (runOrchestrator.js's own `activeCardIds.delete`
   * lives inside a `runCard()` that does not exist for them), so the reaper must still be able to
   * release and reap its own entries -- that is T-0289/#314's fix and is preserved here. The rule
   * is "never touch an entry you did not add", not "never touch the Set".
   */
  function orchestratorOwns(taskId) {
    return Boolean(activeCardIds && activeCardIds.has(taskId) && !readoptedCardIds.has(taskId));
  }

  /** Whether a run record is on disk that names a scope: a finished run has none left. */
  async function hasUnfinishedRecord(taskId) {
    const state = runsDir ? await readRunStateFn({ runsDir, taskId }) : null;
    return Boolean(state && recordedScope(state));
  }

  /** Removes only an id this module readopted. Never evicts an orchestrator-owned run. */
  function releaseReadoption(taskId) {
    if (!readoptedCardIds.has(taskId)) return false;
    readoptedCardIds.delete(taskId);
    releasedAny = true;
    if (activeCardIds && typeof activeCardIds.delete === "function") activeCardIds.delete(taskId);
    return true;
  }

  /**
   * Last check before any status write. `checkRunStatus` awaits (a file read plus one or more
   * stats), and the orphan-candidate path additionally spans a grace window measured across
   * sweeps -- a run can legitimately start in either gap, via POST /run or the auto-launch
   * poller. Re-reading the authority immediately before the write closes that race; without it a
   * reap lands on top of a run that started microseconds earlier, producing exactly the
   * live-run-marked-blocked symptom this fix exists to remove.
   */
  function suppressedByOwnership(taskId, verdict, diagnostics) {
    if (!orchestratorOwns(taskId)) return false;
    logger.log(
      `orphan-reaper: card ${taskId} would have been reaped (verdict=${verdict}) but the ` +
        `orchestrator still owns it -- suppressed, its own run will finish it ` +
        `[${describeRunStatus(diagnostics)}]`
    );
    return true;
  }

  /**
   * Four-way liveness verdict for a card's recorded run, plus the raw inputs the verdict was
   * built on -- so a reap can log exactly why it fired (see `describeRunStatus` below) instead of
   * requiring a human to reconstruct it live, as happened for both T-0276 and T-0287. Verdicts:
   *
   * - "alive": a recorded pid the OS confirms is running (`isPidAliveFn` returned true). The
   *   strongest signal available -- safe to trust indefinitely (e.g. `readopt` into
   *   `activeCardIds`).
   * - "deferred": there's evidence of life (a fresh run log -- either corroborating a
   *   pid the OS could NOT confirm, or standing in when the runstate itself is missing/
   *   unreadable/malformed, see below) but nothing as strong as a confirmed-alive pid. Neither
   *   reaped nor trusted forever -- stays a re-checkable candidate every sweep until it resolves
   *   one way or the other (see the "T-0289 correctness regression" tests in
   *   orphanReaper.test.js for why treating this the same as "alive" was itself a bug: a card
   *   readopted on corroboration alone had no path back to being reaped if its run then actually
   *   died, since nothing outside a genuine `runCard()` span ever calls `activeCardIds.delete`).
   * - "wedged": recorded pid is confirmed alive, but its run log has gone stale well past
   *   `wedgedStaleMs` -- see `isRunWedged`'s own docstring for why this is a distinct condition
   *   from "dead" (only meaningful once a pid is actually confirmed; an unconfirmed pid falls
   *   under "deferred"/"dead" instead, since there's no live process to call wedged).
   * - "dead": no evidence of life at all -- reap immediately.
   *
   * No runsDir configured (e.g. legacy test callers) preserves the pre-fix behavior: always
   * "dead".
   */
  async function checkRunStatus(taskId, { callLimit = () => SCOPE_CALL_LIMIT_MS } = {}) {
    const startedAt = now();
    if (!runsDir) return { verdict: "dead", diagnostics: null };
    const state = await readRunStateFn({ runsDir, taskId });

    if (!state) {
      // Candidate #2 from the card: the runstate file was missing, unreadable, or malformed
      // (readRunState returns null for all three -- see its own docstring), so there's no
      // `runLogPath` to consult via isRunLive. Fall back to finding the task's run log directly
      // by its deterministic `${taskId}-<timestamp>.jsonl` naming (see freshestRunLogMtimeForTask)
      // -- a log still being written is corroborating evidence of life even when the runstate
      // record of *why* can't be trusted.
      const mtimeMs = await freshestRunLogMtimeForTaskFn({ runsDir, taskId, readdirFn, statFn });
      const logAgeMs = mtimeMs === null ? null : now() - mtimeMs;
      const diagnostics = { pid: null, pidAlive: null, logAgeMs, heartbeatAgeMs: null };
      const corroborated = logAgeMs !== null && logAgeMs < heartbeatStaleMs;
      return { verdict: corroborated ? "deferred" : "dead", diagnostics };
    }

    const diagnostics = await gatherDiagnostics(state);
    // T-0525: for a run with a scope, a living recorded pid counts only if it is in that scope --
    // a number can be another program's by now. Unreadable = unknown, which is neither alive nor
    // dead: nothing is taken over or signalled on it.
    const scope = recordedScope(state);
    let pidConfirmedAlive = typeof state.pid === "number" && isPidAliveFn(state.pid);
    let membershipUnknown = false;
    if (scope && pidConfirmedAlive) {
      const timeoutMs = callLimit(); // asked only now: reading the run's files took time too
      const members = timeoutMs > 0 ? await listScopeProcessesFn(scope, { timeoutMs }) : null;
      if (members === null) {
        pidConfirmedAlive = false;
        membershipUnknown = true;
      } else {
        pidConfirmedAlive = members.includes(state.pid);
      }
    }
    const pidAliveForLiveness = scope ? () => pidConfirmedAlive : isPidAliveFn;
    const live = await isRunLiveFn({ state, now: now(), heartbeatStaleMs, isPidAliveFn: pidAliveForLiveness });
    if (!live) return { verdict: membershipUnknown ? "unverified" : "dead", diagnostics, state, scope, startedAt };
    if (!pidConfirmedAlive) return { verdict: "deferred", diagnostics, state, scope };
    const wedged = await isRunWedgedFn({ state, now: now(), wedgedStaleMs });
    return { verdict: wedged ? "wedged" : "alive", diagnostics, state, scope };
  }

  /** Whether the run state on disk still describes the phase `state` was read from. */
  async function samePhase(taskId, state) {
    if (!runsDir) return true;
    const current = await readRunStateFn({ runsDir, taskId });
    return state ? isSameRecordedPhase(state, current) : !current;
  }

  /** What is left of `totalMs` since `startedAt`: slow calls count, and so does each wait. */
  function timeBudget(totalMs, startedAt = now()) {
    let waited = 0;
    const left = () => Math.max(0, totalMs - Math.max(waited, now() - startedAt));
    return {
      left,
      /** The limit for one systemd call: its own, or what is left if that is less. */
      callLimit: () => Math.min(SCOPE_CALL_LIMIT_MS, left()),
      async wait() {
        const step = Math.min(stopPollMs, left());
        if (step === 0) return;
        await delayFn(step);
        waited += step;
      }
    };
  }

  /**
   * Waits (in `delayFn` steps, so a test can drive it) until the scope is surely gone. Starts no
   * call once the time is up. Resolves "gone", "changed" (the recorded phase is no longer the one this clean-up was decided
   * for) or "active" (still there, or not knowable, when the time ran out).
   */
  async function waitUntilGone(taskId, state, scope, budget) {
    for (let timeoutMs = budget.callLimit(); timeoutMs > 0; timeoutMs = budget.callLimit()) {
      if ((await isScopeActiveFn(scope, { timeoutMs })) === false) return "gone";
      await budget.wait();
      if (!(await samePhase(taskId, state))) return "changed";
    }
    return "active";
  }

  /**
   * One failed look at a scope proves nothing: looks at the whole run again until the time limit,
   * counted from the start of that first look (`status.startedAt`).
   * Resolves the newer status, still "unverified" if nothing could be found out, or null when the
   * recorded phase changed.
   */
  async function retryUnverified(taskId, first) {
    const budget = timeBudget(stopLimitMs, first.startedAt);
    let current = first;
    for (;;) {
      await budget.wait();
      if (budget.left() === 0) return current;
      current = await checkRunStatus(taskId, { callLimit: budget.callLimit });
      if (!isSameRecordedPhase(first.state, current.state)) return null;
      if (current.verdict !== "unverified") return current;
    }
  }

  /**
   * T-0525: ends what is left of a run through its scope, for the phase `state` describes.
   * SIGTERM, wait, then SIGKILL, independent of whether `claude` itself is still there. A sent
   * signal proves nothing: only `isScopeActive() === false` counts as ended. Resolves
   * `{ result: "ended" | "changed" | "not-ended", note? }`; never throws.
   */
  async function endScope(taskId, state, scope) {
    try {
      if ((await isScopeActiveFn(scope)) === false) return { result: "ended" };
      for (const [signal, waitMs] of [
        ["SIGTERM", stopGraceMs],
        ["SIGKILL", stopLimitMs]
      ]) {
        // A stop never goes to a newer phase than the one that was found dead or wedged.
        if (!(await samePhase(taskId, state))) return { result: "changed" };
        const budget = timeBudget(waitMs);
        const sent = await stopRunScopeFn(scope, { signal, timeoutMs: budget.callLimit() });
        if (sent?.state === "gone") return { result: "ended" };
        if (sent?.state === "failed") {
          logger.error(`assembled-board: ${signal} to scope ${scope.unit} for ${taskId} failed: ${sent.error?.message ?? sent.error}`);
        }
        const waited = await waitUntilGone(taskId, state, scope, budget);
        if (waited === "gone") return { result: "ended" };
        if (waited === "changed") return { result: "changed" };
      }
      const left = await listScopeProcessesFn(scope);
      const what =
        left === null
          ? "the list of its processes could not be read"
          : left.length
            ? `processes still in it: ${left.join(", ")}`
            : "it could not be established that it ended";
      return {
        result: "not-ended",
        note: `scope ${scope.unit} was sent SIGTERM and SIGKILL but is not known to have ended (${what}); reset to blocked. Stop its processes by hand before starting this card again.`
      };
    } catch (err) {
      logger.error(`assembled-board: failed to stop scope ${scope.unit} for ${taskId}: ${err.message}`);
      return { result: "not-ended", note: `scope ${scope.unit} could not be stopped (${err.message}); reset to blocked.` };
    }
  }

  /**
   * Everything that has to happen before a card is released: stop the leftovers, then re-check
   * who owns the run. Resolves the note to write, or null when the card must be left alone this
   * sweep (the phase changed, or the orchestrator has the run).
   */
  async function prepareRelease(task, status) {
    const { verdict, diagnostics, state, scope } = status;
    if (suppressedByOwnership(task.id, verdict, diagnostics)) return null;
    let note = verdict === "wedged" ? WEDGED_NOTE_TEXT : RECOVERY_NOTE_TEXT;
    let unsafe = true; // whether something of the run may be left
    if (verdict === "unverified") {
      const current = await retryUnverified(task.id, status);
      if (!current || current.verdict === "deferred") return null;
      if (current.verdict === "alive") {
        readopt(task.id);
        return null;
      }
      if (current.verdict !== "unverified") return prepareRelease(task, current);
      note = unverifiedNote(state, scope);
    } else if (scope) {
      const ended = await endScope(task.id, state, scope);
      if (ended.result === "changed") {
        logger.log(`orphan-reaper: card ${task.id}'s recorded phase changed during the clean-up -- given up, will look again next sweep`);
        return null;
      }
      if (ended.result === "not-ended") note = ended.note;
      else unsafe = false;
    } else if (runsDir) {
      const why = unsafeToStopNote(state);
      note = verdict === "wedged" ? `${WEDGED_NOTE_TEXT.replace("its scope was stopped, ", "")} Also: ${why}` : `${RECOVERY_NOTE_TEXT} ${why}`;
    }
    // Directly before the card is changed and its run state cleared: still the same phase, and
    // still not the orchestrator's (a run the reaper took over included).
    if (!(await samePhase(task.id, state))) return null;
    if (suppressedByOwnership(task.id, verdict, diagnostics)) return null;
    return { note, unsafe };
  }

  /**
   * prepareRelease, then reapCard. Resolves whether the card was released. Never throws: one card's
   * failed write must not keep the sweep from the others, and the next sweep tries again.
   */
  async function releaseCard(task, info) {
    if (suppressedByOwnership(task.id, info.verdict, info.diagnostics)) return false;
    // From here until the card is written it counts as active, taken over by this module: no run can
    // start on it, by hand or by itself, and so no new phase can begin. If it is not released now,
    // it stays taken over and every later sweep looks at it.
    readopt(task.id);
    const prepared = await prepareRelease(task, info);
    if (prepared === null) return false;
    // Kept for releaseMovedCards: if the card is moved before it is written, nothing is stopped twice.
    cleanedUp.set(task.id, { state: info.state, note: prepared.unsafe ? prepared.note : null });
    for (let attempt = 1; attempt <= RELEASE_ATTEMPTS; attempt += 1) {
      const result = await writeRelease(task, info, prepared);
      if (result !== "stale") return result === "released";
    }
    logger.log(`orphan-reaper: card ${task.id} kept changing while it was to be released -- left alone, will look again next sweep`);
    return false;
  }

  /** One try of the write that releases a card. Resolves "released", "left" or "stale" (it changed meanwhile). */
  async function writeRelease(task, info, { note }) {
    // Stopping a scope takes a while: write to the card as it is now, not as the sweep first read it.
    const current = typeof store.get === "function" ? await store.get(task.id) : task;
    // Somebody moved the card meanwhile: releaseMovedCards, at the end of each sweep.
    if (!current || !ORPHANABLE_STATUSES.has(current.status)) return "left";
    if (!(await samePhase(task.id, info.state))) return "left";
    if (suppressedByOwnership(task.id, info.verdict, info.diagnostics)) return "left";
    return blockAndRelease(current, info, note);
  }

  /**
   * Blocks `card` with `note` (or writes only the note, if `status` is the card's own), and only
   * then stops counting it as active. Resolves "released", "left" (the write failed, the next sweep tries again) or "stale" (the card changed).
   */
  async function blockAndRelease(card, info, note, status = "blocked") {
    try {
      await reapCard(store, hub, card, { repoRoot, tasksDir, git, taskStoreKind }, note, {
        status,
        logger,
        verdict: info.verdict,
        diagnostics: info.diagnostics,
        runsDir,
        // The write to the card takes time too: a record that a new run has made since stays.
        clearRunStateFn: async (args) => {
          if (!(await samePhase(card.id, info.state)) || orchestratorOwns(card.id)) return;
          await clearRunStateFn(args);
        }
      });
      releaseReadoption(card.id);
      cleanedUp.delete(card.id);
      return "released";
    } catch (err) {
      if (err instanceof StaleWriteError) return "stale";
      logger.error(`orphan-reaper: card ${card.id} could not be released: ${err.message} -- will try again next sweep`);
      return "left";
    }
  }

  /**
   * A card this module took over can be moved by somebody before its run ends. Its status is then
   * theirs, but it must not count as active for ever: that would hold back every other run. Each
   * sweep looks at it until its run is over. If something of the run may be left, it stops counting
   * all the same, with a note on the card; one that was set to ready, which the board would start
   * again by itself, is blocked. That write is conditional, so the status it goes by is the newest.
   */
  async function releaseMovedCards() {
    const get = async (id) => (typeof store.get === "function" ? store.get(id) : (await store.list()).find((task) => task.id === id));
    for (const id of [...readoptedCardIds]) {
      const before = cleanedUp.get(id);
      cleanedUp.delete(id);
      if (ORPHANABLE_STATUSES.has((await get(id))?.status)) continue;
      const found = before && (await samePhase(id, before.state)) ? { ...before, info: { verdict: "dead", diagnostics: null, state: before.state } } : await lookAtMoved(id);
      if (!found || !(await samePhase(id, found.state))) continue;
      const { note, info, state } = found;
      let card = null;
      let result = "stale";
      for (let attempt = 1; note && result === "stale" && attempt <= RELEASE_ATTEMPTS; attempt += 1) {
        card = await get(id);
        if (!card || ORPHANABLE_STATUSES.has(card.status)) break; // deleted, or moved back: the next sweep's ordinary path
        const text = note.replace("reset to blocked", card.status === "ready" ? "set from ready to blocked" : "the card was moved meanwhile and keeps its status");
        result = await blockAndRelease(card, info, text, card.status === "ready" ? "blocked" : card.status);
      }
      if (note && card) continue;
      // Nothing of the run is left (or the card is gone), so a new one may start as soon as this is released.
      releaseReadoption(id);
      await clearRunStateFn({ runsDir, taskId: id }); // queued before anything a new run could write
      logger.log(
        `orphan-reaper: card ${id} was moved while its run was tracked; no longer counted as active ` +
          `(${recordedScope(state)?.unit ?? "no scope"})`
      );
    }
  }

  /** What is left of a moved card's run, stopped if need be. Resolves { state, note, info }, or null to look again next sweep. */
  async function lookAtMoved(id) {
    let info = await checkRunStatus(id);
    if (info.verdict === "unverified") info = await retryUnverified(id, info);
    if (!info || info.verdict === "alive" || info.verdict === "deferred") return null;
    const { verdict, state, scope } = info;
    if (verdict === "unverified") return { state, info, note: unverifiedNote(state, scope) };
    if (!scope) return { state, info, note: runsDir ? `${unsafeToStopNote(state)} reset to blocked.` : null };
    const ended = await endScope(id, state, scope);
    return ended.result === "changed" ? null : { state, info, note: ended.note ?? null };
  }

  /** Raw liveness inputs for a card's recorded run, gathered once per checkRunStatus call so a reap decision can log exactly what it saw. Never throws -- a diagnostics gap must never block a reap decision. */
  async function gatherDiagnostics(state) {
    if (!state) return { pid: null, pidAlive: null, logAgeMs: null, heartbeatAgeMs: null };
    const pid = typeof state.pid === "number" ? state.pid : null;
    const pidAlive = pid === null ? null : isPidAliveFn(pid);
    let logAgeMs = null;
    if (state.runLogPath) {
      try {
        const stat = await statFn(state.runLogPath);
        logAgeMs = now() - stat.mtimeMs;
      } catch {
        // no run log to age -- logAgeMs stays null
      }
    }
    // Diagnostic-only, like `updatedAt` itself -- see writeRunState's docstring. Surfaced in the
    // journal for a human to see, never consulted by the verdict above.
    const heartbeatAgeMs = state.updatedAt ? now() - Date.parse(state.updatedAt) : null;
    return { pid, pidAlive, logAgeMs, heartbeatAgeMs };
  }

  function readopt(taskId) {
    orphanSince.delete(taskId);
    if (orchestratorOwns(taskId)) return; // claimed while its liveness was being checked
    readoptedCardIds.add(taskId);
    if (activeCardIds && typeof activeCardIds.add === "function") {
      activeCardIds.add(taskId);
    }
  }

  async function reapOnStartup() {
    if (!enabled || !reapingAllowed("reapOnStartup")) return [];
    const tasks = await store.list();
    const reaped = [];
    for (const task of tasks) {
      if (!ORPHANABLE_STATUSES.has(task.status)) {
        // Moved before the restart while its run was still tracked: what is left of that run must
        // not run beside a new one. The first sweep looks at it.
        if (await hasUnfinishedRecord(task.id)) readopt(task.id);
        continue;
      }
      const status = await checkRunStatus(task.id);
      const { verdict, diagnostics } = status;
      if (verdict === "alive") {
        readopt(task.id);
        logger.log(`assembled-board: card ${task.id} still has a live run (survived restart) -- re-adopted, not reaped`);
        continue;
      }
      if (verdict === "deferred") {
        // Weaker-than-confirmed-alive evidence of life (see checkRunStatus's docstring) -- not
        // reaped, but also NOT readopted: readopt() has no way back once activeCardIds contains
        // this taskId, so a card only ever readopted on corroboration would be stranded forever
        // if its run then genuinely died. Leaving status/activeCardIds untouched lets sweepOnce's
        // normal orphan-candidate grace window (task not in activeCardIds, status still
        // in-progress/validation) pick it up and keep re-evaluating it on its own schedule.
        logger.log(
          `assembled-board: card ${task.id}'s recorded run state is inconclusive but its run log is still fresh -- ` +
            `deferring reap, leaving status as-is for the next sweep to re-evaluate [${describeRunStatus(diagnostics)}]`
        );
        continue;
      }
      if (verdict === "wedged") {
        if (!(await releaseCard(task, status))) continue;
        reaped.push(task.id);
        logger.log(
          `assembled-board: card ${task.id}'s recorded pid was alive but its run log was stale on startup -- ` +
            `its scope was stopped (or, with no scope recorded, nothing was signalled) and it was reset to blocked ` +
            `(was ${task.status}) [${describeRunStatus(diagnostics)}]`
        );
        continue;
      }
      if (!(await releaseCard(task, status))) continue;
      reaped.push(task.id);
      logger.log(
        `assembled-board: recovered orphaned card ${task.id} on startup (was ${task.status}) [${describeRunStatus(diagnostics)}]`
      );
    }
    return reaped;
  }

  let sweepInFlight = null;

  /** Stopping a scope can outlast the interval: a call during a sweep joins that sweep. */
  function sweepOnce() {
    sweepInFlight ??= performSweep().finally(() => {
      sweepInFlight = null;
    });
    return sweepInFlight;
  }

  async function performSweep() {
    if (!reapingAllowed("sweepOnce")) return [];
    if (!enabled) return [];
    const tasks = await store.list();
    const stillCandidate = new Set();
    const reaped = [];

    for (const task of tasks) {
      if (!ORPHANABLE_STATUSES.has(task.status)) continue;

      if (activeCardIds.has(task.id)) {
        orphanSince.delete(task.id);
        // Still tracked as in-flight by this process -- normally left entirely alone. The one
        // exception is exactly T-0185: a card whose own runCard() is genuinely still awaiting
        // its child's exit, but that child (or a grandchild it spawned, e.g. a hung headless
        // Godot test) is wedged. A phase-level timeout (runOrchestrator.js) should normally
        // catch this on its own; this is the backstop for the gap while that timeout hasn't
        // fired yet. Only the process is killed here, never the card's status -- once the kill
        // lands, the owning runCard()'s own `_runPhase` observes the real exit and finishes the
        // card through its normal crash-handling path, exactly like any other process death.
        if (runsDir || readoptedCardIds.has(task.id)) {
          const status = await checkRunStatus(task.id);
          const { verdict, diagnostics } = status;
          if (verdict === "wedged" && orchestratorOwns(task.id)) {
            // T-0525: only through the recorded scope of this very phase, never by a bare pid.
            // The status stays with the orchestrator either way.
            if (status.scope) {
              const ended = await endScope(task.id, status.state, status.scope);
              logger.log(
                `assembled-board: card ${task.id} has a live pid but a stale run log while still tracked as active -- ` +
                  `treated as wedged, its scope was stopped (${ended.result}); its own run will observe the exit and finish ` +
                  `handling it [${describeRunStatus(diagnostics)}]`
              );
            } else {
              logger.log(
                `assembled-board: card ${task.id} has a live pid but a stale run log while still tracked as active -- ` +
                  `wedged, but no scope is recorded, so no signal was sent [${describeRunStatus(diagnostics)}]`
              );
            }
          } else if (verdict === "dead" && orchestratorOwns(task.id)) {
            // Our inference says "dead" for a card the orchestrator owns -- that is this module
            // being wrong (a since-exited pid from the previous phase alongside a quiet log), not
            // a dead run. Suppress, and say so loudly: a silently suppressed reap is as invisible
            // as a silently fired one, and both cost us a day.
            suppressedByOwnership(task.id, verdict, diagnostics);
          } else if (["dead", "wedged", "unverified"].includes(verdict) && readoptedCardIds.has(task.id)) {
            // T-0525: a wedged one comes here too. No runCard() of this process would see its exit,
            // so after the stop (or without one, if no scope is recorded) the reaper releases it.
            // Backstop for a card that reached activeCardIds via readopt() (a confirmed-alive
            // pid at readopt time -- legitimate at the time) whose run has since genuinely ended
            // with no runCard() in this process ever tracking it to notice: a readopted card's
            // activeCardIds membership has no other exit path (runOrchestrator.js's own
            // activeCardIds.delete lives inside a runCard() that doesn't exist for it), so
            // without this it would be stranded at in-progress/validation forever, pinning
            // hasActiveRuns() true. Only fires on a genuine "dead" verdict (confirmed pid gone,
            // no corroborating fresh log) -- never on "deferred", which is left alone here same
            // as anywhere else. Gated on readoptedCardIds (VALIDATION FAIL #2's fix): a card
            // added to activeCardIds by a genuine runCard() span already has its own exit path
            // and must never have its status touched here, even during the normal quiet window
            // between runOrchestrator.js's per-phase writeRunState calls (e.g. mid PR-open,
            // which can legitimately run past DEFAULT_HEARTBEAT_STALE_MS) when the runstate on
            // disk can transiently hold a since-exited child's pid alongside a stale-looking log.
            if (!(await releaseCard(task, status))) continue;
            reaped.push(task.id);
            logger.log(
              `assembled-board: card ${task.id} was tracked as active (likely re-adopted after a confirmed-alive pid ` +
                `check) but its run is now ${verdict} -- reaped [${describeRunStatus(diagnostics)}]`
            );
          }
        }
        continue;
      }

      stillCandidate.add(task.id);
      if (!orphanSince.has(task.id)) {
        orphanSince.set(task.id, now());
      }

      const waited = now() - orphanSince.get(task.id);
      if (waited < graceMs) {
        // #322 made every reap and every ownership suppression loud, but this branch -- "seen at
        // in-progress, not yet old enough to judge" -- stayed silent, so a card being held (and
        // then reaped a sweep later) left no trace at all. On 2026-09-04 that is why T-0302's
        // false reap ran invisibly for hours: nothing in the journal mentioned the card between
        // its launch and its blocked status. Every sweep decision now says something.
        logger.log(
          `orphan-reaper: card ${task.id} (${task.status}) is inside the launch grace window ` +
            `(${waited}ms of ${graceMs}ms) -- left alone, will re-evaluate next sweep`
        );
      }

      if (waited >= graceMs) {
        const status = await checkRunStatus(task.id);
        const { verdict: runStatus, diagnostics } = status;
        if (runStatus === "alive") {
          readopt(task.id);
          stillCandidate.delete(task.id);
          logger.log(`assembled-board: card ${task.id} still has a live run (untracked by this process) -- re-adopted, not reaped`);
          continue;
        }
        if (runStatus === "deferred") {
          // Left as a candidate (orphanSince untouched, stillCandidate already holds it) so the
          // very next sweep re-checks it -- if the log keeps moving it keeps deferring
          // indefinitely (see the "T-0289 correctness regression" tests), and if it goes stale
          // the verdict becomes "dead" and it reaps normally.
          logger.log(
            `assembled-board: card ${task.id}'s recorded run state is inconclusive but its run log is still fresh -- ` +
              `deferring reap, will recheck next sweep [${describeRunStatus(diagnostics)}]`
          );
          continue;
        }
        if (runStatus === "wedged") {
          if (!(await releaseCard(task, status))) continue;
          orphanSince.delete(task.id);
          reaped.push(task.id);
          logger.log(
            `assembled-board: card ${task.id}'s recorded pid was alive but its run log was stale -- ` +
              `its scope was stopped (or, with no scope recorded, nothing was signalled) and it was reset to blocked ` +
              `[${describeRunStatus(diagnostics)}]`
          );
          continue;
        }
        if (!(await releaseCard(task, status))) continue;
        orphanSince.delete(task.id);
        reaped.push(task.id);
        logger.log(
          `assembled-board: recovered orphaned card ${task.id} (was ${task.status}, no active run) [${describeRunStatus(diagnostics)}]`
        );
      }
    }

    await releaseMovedCards();
    if (releasedAny && activeCardIds?.size === 0) onIdle();
    releasedAny = false;

    for (const id of orphanSince.keys()) {
      if (!stillCandidate.has(id)) orphanSince.delete(id);
    }

    return reaped;
  }

  function start() {
    if (!enabled || !reapingAllowed("start") || timer) return;
    timer = setInterval(() => {
      sweepOnce().catch((err) => logger.error(`assembled-board: orphan sweep failed: ${err.message}`));
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    reapOnStartup,
    sweepOnce,
    start,
    stop,
    orchestratorOwns,
    get enabled() {
      return enabled;
    }
  };
}

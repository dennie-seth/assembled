import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createCard as createCardDefault } from "./cardCreation.js";
import { approvalConditions, needsApproval } from "../lib/approvalGate.js";
import { APPROVAL_DATA_BRANCH, SNAPSHOT_FILE, checkSnapshotCommit } from "../lib/approvalSnapshotSource.js";

/**
 * T-0505: the board server's own watch on the approval snapshot.
 *
 * CI refuses a snapshot older than 24h (`BOARD_APPROVAL_LEDGER_STALE_HOURS`); the scheduled job
 * publishes it to the data branch `board/approval-data` (T-0434, T-0520). Since T-0521 that branch
 * is the only copy: nothing here reads develop. A stopped timer or a broken script cannot report
 * itself, so this runs in the board process -- independent of that timer, its service unit and its
 * script. It only reads: `origin/board/approval-data` and the job's log folder.
 *
 * Two checks, each good, bad or unknown. One card (identified by marker first line + title + agent):
 *  - the snapshot on origin/board/approval-data is older than 18h, or the shared check
 *    (`checkSnapshotCommit`, the one CI uses) finds anything wrong with it, or the branch is gone: bad. Every run
 *    publishes, so a healthy snapshot is a little over 4h old at most while the PC is on;
 *  - the job's last logged run is more than 9h ago (two missed 4-hourly runs): bad. Judged only an
 *    hour after this process started (or woke from sleep), so a run the timer catches up after the
 *    PC was off can finish. Unknown while waiting, for a missing log before 9h, and for an
 *    unreadable log.
 * One bad result raises the alert; only two good results retire it. One failed refresh with a young
 * ledger and a live job is deliberately NOT an alert; the card quotes the job's last result.
 * Only the board process that owns the database checks (`owned`).
 */

export const LEDGER_ALERT_AGE_HOURS = 18;
export const MISSED_RUN_HOURS = 9;
export const STARTUP_GRACE_MS = 60 * 60_000;
export const WATCH_INTERVAL_MS = 60 * 60_000;
export const CI_REFUSES_AFTER_HOURS = 24;
export const ALERT_MARKER = "<!-- approval-ledger-watch -->";
export const ALERT_TITLE = "Approval snapshot on board/approval-data is stale or its publication stopped running";
/** Titles an alert opened before T-0521 carries. Such a card is still ours: it is retired, never duplicated. */
export const LEGACY_ALERT_TITLES = Object.freeze(["Approval ledger on develop is stale or its refresh stopped running"]);
export const ALERT_AGENT = "dispatch";
export const LEDGER_RELATIVE_PATH = SNAPSHOT_FILE;

const HOUR_MS = 3600_000;
const CLOSED_STATUSES = new Set(["done", "retired"]);
const DISABLE_VALUES = new Set(["0", "false", "off", "no"]);
const execFileAsync = promisify(execFile);

export function approvalLedgerWatchEnabledFromEnv() {
  return !DISABLE_VALUES.has((process.env.BOARD_LEDGER_WATCH ?? "").toLowerCase());
}

/** Same default directory the export job writes to (ops/exportApprovalLedgerScheduled.js). */
export function ledgerExportLogDir(env = process.env) {
  return env.BOARD_LEDGER_EXPORT_LOG_DIR || path.join(os.homedir(), ".local", "state", "board-ledger-export");
}

/**
 * Reads the job's `history.log` (`<iso timestamp> <summary>` per line): the latest entry that is
 * not dated after `now`. A future-dated entry is no proof of a run. Null when there is none.
 */
export function parseLastRun(text, now = new Date()) {
  let best = null;
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const space = line.indexOf(" ");
    const stamp = space === -1 ? line : line.slice(0, space);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(stamp)) continue;
    const at = new Date(stamp);
    if (Number.isNaN(at.getTime()) || at.getTime() > now.getTime()) continue;
    if (!best || at.getTime() >= best.at.getTime()) best = { at, result: space === -1 ? "" : line.slice(space + 1) };
  }
  return best;
}

async function defaultReadLastRun({ logDir = ledgerExportLogDir(), now = () => new Date() } = {}) {
  let text;
  try {
    text = await fs.readFile(path.join(logDir, "history.log"), "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  return parseLastRun(text, now());
}

/**
 * Fetches origin/board/approval-data, then checks the commit it points to with the same function CI uses
 * (`checkSnapshotCommit`: the list, its parent, `card_count`, `removed_ids`). Only the age is judged here.
 *
 * - The branch does not exist on origin: `ok: false` with that reason; the last copy is not used.
 * - Any other failed fetch: the last copy is still read and `fetchFailed` is true (`usedLastCopy` says
 *   whether there was one); the caller must not retire an alert on it.
 * - The check finds anything: `ok: false`, with `reason` giving what it found.
 * `--no-write-fetch-head` leaves FETCH_HEAD alone in the live checkout.
 */
export async function readOriginLedger({ repoRoot, branch = APPROVAL_DATA_BRANCH, execFileFn = execFileAsync, timeoutMs = 60_000 }) {
  let fetchFailed = false;
  try {
    await execFileFn("git", ["fetch", "--no-write-fetch-head", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: repoRoot,
      timeout: timeoutMs
    });
  } catch (err) {
    if (/couldn.t find remote ref/i.test(`${err?.stderr ?? ""}${err?.message ?? ""}`)) {
      return { ok: false, generatedAt: null, fetchFailed: false, usedLastCopy: false, reason: `origin has no ${branch} branch (it was deleted, or never published)` };
    }
    fetchFailed = true;
  }
  let sha;
  try {
    const { stdout } = await execFileFn("git", ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`], { cwd: repoRoot, timeout: timeoutMs });
    sha = String(stdout).trim();
  } catch {
    return { ok: false, generatedAt: null, fetchFailed, usedLastCopy: false, reason: `no copy of ${branch} could be read` };
  }
  const checked = await checkSnapshotCommit({ cwd: repoRoot, sha, execFileFn });
  const raw = checked.snapshot?.generated_at;
  const generatedAt = typeof raw === "string" && !Number.isNaN(Date.parse(raw)) ? new Date(raw) : null;
  if (checked.problems.length > 0) {
    return { ok: false, generatedAt, fetchFailed, usedLastCopy: fetchFailed, reason: checked.problems.map((p) => p.message).join("; ") };
  }
  if (!generatedAt) return { ok: false, generatedAt: null, fetchFailed, usedLastCopy: fetchFailed, reason: "the snapshot has no readable date" };
  return { ok: true, generatedAt, fetchFailed, usedLastCopy: fetchFailed };
}

/**
 * Pure decision. Each check is "good", "bad" or "unknown"; one bad raises the alert, two good
 * retire it. A ledger that is missing, unreadable or dated in the future is bad; a ledger that
 * could not be read at all (null) is unknown. The missed-run check is unknown during the grace
 * hour, for a missing log before 9h of uptime, and when the log was unreadable.
 * `graceStartedAt` (default `startedAt`) is where the grace hour counts from; it moves forward
 * after a sleep, while a missing log still counts from `startedAt`.
 */
export function evaluateLedgerWatch({
  ledger,
  lastRun,
  now,
  startedAt,
  graceStartedAt = startedAt,
  lastRunUnreadable = false
}) {
  const nowMs = now.getTime();
  const reasons = [];

  let ledgerAgeHours = null;
  let ledgerState = "unknown";
  if (ledger) {
    if (ledger.ok && ledger.generatedAt) {
      const age = (nowMs - ledger.generatedAt.getTime()) / HOUR_MS;
      if (age >= 0) ledgerAgeHours = age;
    }
    ledgerState = ledgerAgeHours === null || ledgerAgeHours > LEDGER_ALERT_AGE_HOURS ? "bad" : "good";
  }
  if (ledgerState === "bad") reasons.push("ledger-old");

  const run = lastRun?.at && lastRun.at.getTime() <= nowMs ? lastRun : null;
  const lastRunAgeHours = run ? (nowMs - run.at.getTime()) / HOUR_MS : null;
  let runState = "unknown";
  if (!lastRunUnreadable && nowMs - graceStartedAt.getTime() >= STARTUP_GRACE_MS) {
    if (run) runState = lastRunAgeHours > MISSED_RUN_HOURS ? "bad" : "good";
    else if ((nowMs - startedAt.getTime()) / HOUR_MS > MISSED_RUN_HOURS) runState = "bad";
  }
  if (runState === "bad") reasons.push("missed-runs");

  return {
    alert: reasons.length > 0,
    // A failed fetch means this is the last copy, not the current one: it keeps an open alert open.
    retire: ledgerState === "good" && runState === "good" && !ledger?.fetchFailed,
    ledger: ledgerState,
    lastRun: runState,
    reasons,
    ledgerAgeHours,
    lastRunAgeHours
  };
}

function fmtHours(h) {
  return h === null ? "unknown" : `${h.toFixed(1)}h`;
}

/** The alert card's fields. */
export function draftAlertCard({ evaluation, ledger, lastRun, lastRunUnreadable = false, now, logDir }) {
  const { reasons, ledgerAgeHours, lastRunAgeHours } = evaluation;
  const futureLedger = Boolean(ledger?.ok && ledger.generatedAt && ledger.generatedAt.getTime() > now.getTime());
  let refuseLine;
  if (futureLedger) {
    refuseLine =
      `- **CI may be refusing the snapshot now:** its \`generated_at\` (${ledger.generatedAt.toISOString()}) ` +
      "is in the future and invalid, so no acceptance deadline can be given.";
  } else if (ledger?.ok && ledger.generatedAt) {
    const at = new Date(ledger.generatedAt.getTime() + CI_REFUSES_AFTER_HOURS * HOUR_MS).toISOString();
    refuseLine = `- **CI starts refusing the snapshot at:** ${at} (${CI_REFUSES_AFTER_HOURS}h after its \`generated_at\`).`;
  } else {
    refuseLine =
      "- **CI starts refusing the snapshot at:** already -- no readable snapshot date on origin/board/approval-data, " +
      "so CI may be refusing PRs now.";
  }
  const lastResultLine = lastRunUnreadable
    ? "- **Last job result:** unavailable -- the job's log could not be read (see the board log)"
    : `- **Last job result:** ${lastRun ? lastRun.result || "(empty)" : "none -- the job's log is missing"}`;
  const lines = [
    ALERT_MARKER,
    "",
    "## Context",
    "",
    `Raised by the board's own approval-ledger watch (T-0505) at ${now.toISOString()}.`,
    "",
    ...(reasons.includes("ledger-old")
      ? [
          `- **Snapshot too old:** \`${LEDGER_RELATIVE_PATH}\` on origin/${APPROVAL_DATA_BRANCH} is ${fmtHours(ledgerAgeHours)} old ` +
            `(alert above ${LEDGER_ALERT_AGE_HOURS}h; every run publishes, so a healthy snapshot is a little over 4h old at most while the PC is on).` +
            (ledger?.ok && !futureLedger
              ? ""
              : " The ledger is missing, unreadable or dated in the future, which counts as too old.")
        ]
      : []),
    ...(ledger && !ledger.ok && ledger.reason ? [`- **Snapshot refused:** ${ledger.reason}`] : []),
    ...(reasons.includes("missed-runs")
      ? [
          `- **Missed runs:** the export job's last logged run is ${fmtHours(lastRunAgeHours)} ago` +
            (lastRun ? ` (${lastRun.at.toISOString()})` : ` (no usable log entry found under ${logDir})`) +
            `; more than ${MISSED_RUN_HOURS}h means two missed runs. The timer or the script has stopped.`
        ]
      : []),
    refuseLine,
    lastResultLine,
    ...(ledger?.fetchFailed
      ? [
          ledger.usedLastCopy === false
            ? `- **Fetch failed:** \`git fetch origin ${APPROVAL_DATA_BRANCH}\` failed and there is no earlier copy of origin/${APPROVAL_DATA_BRANCH} to read.`
            : `- **Fetch failed:** \`git fetch origin ${APPROVAL_DATA_BRANCH}\` failed, so the last known copy of origin/${APPROVAL_DATA_BRANCH} was used; the age above may be out of date.`
        ]
      : []),
    "",
    "## What to do",
    "",
    "See \"Scheduled approval-snapshot publication (T-0434, T-0520, T-0521)\" in `tools/board/ops/README.md`.",
    "",
    "1. `systemctl --user status board-ledger-export.timer board-ledger-export.service` and",
    "   `journalctl --user -u board-ledger-export.service -n 50` -- is the timer running, and why did the last run fail?",
    `2. Read \`${logDir}/history.log\` (one line per run).`,
    "3. Run `npm run export:ledger:scheduled` in `tools/board` by hand to publish a fresh snapshot to `" + APPROVAL_DATA_BRANCH + "` now.",
    "",
    "## Acceptance",
    "",
    `- [ ] The snapshot on origin/${APPROVAL_DATA_BRANCH} is under 18h old and the job has run in the last 9h`,
    "",
    "The board retires this card by itself once both checks are good again."
  ];
  return {
    title: ALERT_TITLE,
    status: "ready",
    priority: "P1",
    phase: 7,
    agent: ALERT_AGENT,
    depends_on: [],
    deliverable_type: "code",
    body: lines.join("\n")
  };
}

/** True only for the watch's own card: marker exactly the first line, its own title, agent dispatch. */
export function isOwnAlertCard(t) {
  if (!t || typeof t.body !== "string") return false;
  return t.body.split(/\r?\n/, 1)[0] === ALERT_MARKER && (t.title === ALERT_TITLE || LEGACY_ALERT_TITLES.includes(t.title)) && t.agent === ALERT_AGENT;
}

export function createApprovalLedgerWatch({
  store,
  idAllocator,
  repoRoot,
  tasksDir,
  taskStoreKind = "fs",
  hub,
  owned = true,
  enabled = approvalLedgerWatchEnabledFromEnv(),
  intervalMs = WATCH_INTERVAL_MS,
  now = () => new Date(),
  startedAt = now(),
  logDir = ledgerExportLogDir(),
  readLedgerFn = () => readOriginLedger({ repoRoot }),
  readLastRunFn = () => defaultReadLastRun({ logDir, now }),
  createCardFn = createCardDefault,
  logger = console
}) {
  let timer = null;
  let running = false;
  let generation = 0;
  let graceStartedAt = startedAt;
  let lastTickAt = null;

  // Card writes that have begun. close() waits on these (drain), never on the reads.
  const writes = new Set();
  function trackWrite(promise) {
    const p = Promise.resolve(promise);
    const entry = p.then(
      () => {},
      () => {}
    );
    writes.add(entry);
    entry.then(() => writes.delete(entry));
    return p;
  }

  async function findOpenAlert() {
    const tasks = await store.list();
    return tasks.find((t) => isOwnAlertCard(t) && !CLOSED_STATUSES.has(t.status)) ?? null;
  }

  async function tick() {
    if (!enabled || !owned) return null;
    if (running) return null;
    running = true;
    const gen = generation;
    const stopped = () => gen !== generation;
    try {
      // The two inputs are read separately: one failing must not hide the other.
      let ledger = null;
      try {
        ledger = await readLedgerFn();
      } catch (err) {
        logger.error(`assembled-board: approval-ledger watch could not read the ledger (counts as unknown): ${err.message}`);
      }
      let lastRun = null;
      let lastRunUnreadable = false;
      try {
        lastRun = await readLastRunFn();
      } catch (err) {
        lastRunUnreadable = true;
        logger.error(`assembled-board: approval-ledger watch could not read the export job's log (counts as unknown): ${err.message}`);
      }
      if (ledger?.fetchFailed) {
        logger.warn?.(
          `assembled-board: approval-ledger watch: git fetch origin ${APPROVAL_DATA_BRANCH} failed; ` +
            (ledger.usedLastCopy === false ? `there is no earlier copy of origin/${APPROVAL_DATA_BRANCH} to use` : `using the last known copy of origin/${APPROVAL_DATA_BRANCH} (an open alert is not retired on it)`)
        );
      }
      const at = now();
      if (lastTickAt !== null && at.getTime() - lastTickAt.getTime() > 2 * intervalMs) graceStartedAt = at;
      lastTickAt = at;
      const evaluation = evaluateLedgerWatch({ ledger, lastRun, now: at, startedAt, graceStartedAt, lastRunUnreadable });
      if (stopped()) return null;
      const open = await findOpenAlert();
      if (stopped()) return null;

      if (evaluation.retire) {
        // T-0564: a person may have put the approval gate on the alert. Then a person ends it.
        if (open && !needsApproval(open)) {
          if (stopped()) return null;
          const updated = await trackWrite(
            store.update(open.id, { status: "retired" }, { expected: approvalConditions(open) })
          );
          if (taskStoreKind === "db" && hub && typeof hub.broadcast === "function") {
            hub.broadcast({ type: "changed", id: open.id, task: updated });
          }
          logger.log(`assembled-board: approval-ledger watch retired ${open.id} -- ledger and export job are healthy again`);
        }
        return evaluation;
      }
      if (!evaluation.alert || open) return evaluation;

      if (stopped()) return null;
      const fields = draftAlertCard({ evaluation, ledger, lastRun, lastRunUnreadable, now: at, logDir });
      const created = await trackWrite(createCardFn({ store, idAllocator, repoRoot, tasksDir, fields, taskStoreKind, hub }));
      logger.log(`assembled-board: approval-ledger watch raised ${created.id} (${evaluation.reasons.join(", ")})`);
      return evaluation;
    } catch (err) {
      logger.error(`assembled-board: approval-ledger watch check failed (will retry next hour): ${err.message}`);
      return null;
    } finally {
      running = false;
    }
  }

  function start() {
    if (!enabled || !owned || timer) return;
    tick();
    timer = setInterval(() => {
      tick();
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    generation += 1;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  /** Resolves true once no card write is under way, or false after `timeoutMs`. Reads are not waited for. */
  async function drain({ timeoutMs = 5000 } = {}) {
    if (writes.size === 0) return true;
    let timer;
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([Promise.all([...writes]).then(() => true), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    tick,
    start,
    stop,
    drain,
    get enabled() {
      return enabled && owned;
    }
  };
}

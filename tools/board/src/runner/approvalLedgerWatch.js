import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createCard as createCardDefault } from "./cardCreation.js";

/**
 * T-0505: the board server's own watch on develop's approval ledger.
 *
 * CI refuses a ledger older than 24h (`BOARD_APPROVAL_LEDGER_STALE_HOURS`); the scheduled export
 * (T-0434) refreshes it on develop. A stopped timer or a broken script cannot report itself, so
 * this runs in the board process -- independent of that timer, its service unit and its script. It
 * only reads: `origin/develop`'s ledger and the job's log folder.
 *
 * Two alerts, one card (dedupe by marker, retired once both are good again):
 *  - the ledger on origin/develop is older than 18h (a healthy quiet cycle peaks near 16h);
 *  - the job's last logged run is more than 9h ago (two missed 4-hourly runs). Judged only an hour
 *    after this process started, so a run the timer catches up after the PC was off can finish.
 * One failed refresh with a young ledger and a live job is deliberately NOT an alert; the card
 * quotes the job's last result when one is made.
 */

export const LEDGER_ALERT_AGE_HOURS = 18;
export const MISSED_RUN_HOURS = 9;
export const STARTUP_GRACE_MS = 60 * 60_000;
export const WATCH_INTERVAL_MS = 60 * 60_000;
export const CI_REFUSES_AFTER_HOURS = 24;
export const ALERT_MARKER = "<!-- approval-ledger-watch -->";
export const LEDGER_RELATIVE_PATH = "tools/board/approval-ledger.json";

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
 * Reads the last line of the job's `history.log` (`<iso timestamp> <summary>`). Null when there is
 * no parseable line.
 */
export function parseLastRun(text) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const space = lines[i].indexOf(" ");
    const stamp = space === -1 ? lines[i] : lines[i].slice(0, space);
    const at = new Date(stamp);
    if (Number.isNaN(at.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(stamp)) continue;
    return { at, result: space === -1 ? "" : lines[i].slice(space + 1) };
  }
  return null;
}

async function defaultReadLastRun({ logDir = ledgerExportLogDir() } = {}) {
  let text;
  try {
    text = await fs.readFile(path.join(logDir, "history.log"), "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  return parseLastRun(text);
}

/** Fetches origin/develop (failure is tolerated: the last known ref is used and flagged), then reads the ledger there. */
async function defaultReadLedger({ repoRoot, branch = "develop", execFileFn = execFileAsync, timeoutMs = 60_000 }) {
  let fetchFailed = false;
  try {
    await execFileFn("git", ["fetch", "origin", branch], { cwd: repoRoot, timeout: timeoutMs });
  } catch {
    fetchFailed = true;
  }
  try {
    const { stdout } = await execFileFn("git", ["show", `origin/${branch}:${LEDGER_RELATIVE_PATH}`], {
      cwd: repoRoot,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024
    });
    const generatedAt = new Date(JSON.parse(stdout).generated_at);
    if (Number.isNaN(generatedAt.getTime())) return { ok: false, generatedAt: null, fetchFailed };
    return { ok: true, generatedAt, fetchFailed };
  } catch {
    return { ok: false, generatedAt: null, fetchFailed };
  }
}

/**
 * Pure decision. A ledger that is missing, unreadable or dated in the future counts as too old.
 * @returns {{alert: boolean, reasons: string[], ledgerAgeHours: number|null, lastRunAgeHours: number|null}}
 */
export function evaluateLedgerWatch({ ledger, lastRun, now, startedAt }) {
  const nowMs = now.getTime();
  const reasons = [];

  let ledgerAgeHours = null;
  if (ledger?.ok && ledger.generatedAt) {
    const age = (nowMs - ledger.generatedAt.getTime()) / HOUR_MS;
    if (age >= 0) ledgerAgeHours = age;
  }
  if (ledgerAgeHours === null || ledgerAgeHours > LEDGER_ALERT_AGE_HOURS) reasons.push("ledger-old");

  const uptimeMs = nowMs - startedAt.getTime();
  let lastRunAgeHours = null;
  if (lastRun?.at) lastRunAgeHours = (nowMs - lastRun.at.getTime()) / HOUR_MS;
  if (uptimeMs >= STARTUP_GRACE_MS) {
    const missed = lastRun?.at ? lastRunAgeHours > MISSED_RUN_HOURS : uptimeMs / HOUR_MS > MISSED_RUN_HOURS;
    if (missed) reasons.push("missed-runs");
  }
  return { alert: reasons.length > 0, reasons, ledgerAgeHours, lastRunAgeHours };
}

function fmtHours(h) {
  return h === null ? "unknown" : `${h.toFixed(1)}h`;
}

/** The alert card's fields. */
export function draftAlertCard({ evaluation, ledger, lastRun, now, logDir }) {
  const { reasons, ledgerAgeHours, lastRunAgeHours } = evaluation;
  const refuseAt =
    ledger?.ok && ledger.generatedAt
      ? new Date(ledger.generatedAt.getTime() + CI_REFUSES_AFTER_HOURS * HOUR_MS).toISOString()
      : "already -- no readable ledger date on origin/develop, so CI may be refusing PRs now";
  const lines = [
    ALERT_MARKER,
    "",
    "## Context",
    "",
    `Raised by the board's own approval-ledger watch (T-0505) at ${now.toISOString()}.`,
    "",
    ...(reasons.includes("ledger-old")
      ? [
          `- **Ledger too old:** \`${LEDGER_RELATIVE_PATH}\` on origin/develop is ${fmtHours(ledgerAgeHours)} old ` +
            `(alert above ${LEDGER_ALERT_AGE_HOURS}h; a healthy quiet cycle peaks near 16h).` +
            (ledger?.ok ? "" : " The ledger is missing, unreadable or dated in the future, which counts as too old.")
        ]
      : []),
    ...(reasons.includes("missed-runs")
      ? [
          `- **Missed runs:** the export job's last logged run is ${fmtHours(lastRunAgeHours)} ago` +
            (lastRun ? ` (${lastRun.at.toISOString()})` : " (no log found under " + logDir + ")") +
            `; more than ${MISSED_RUN_HOURS}h means two missed runs. The timer or the script has stopped.`
        ]
      : []),
    `- **CI starts refusing the ledger at:** ${refuseAt} (${CI_REFUSES_AFTER_HOURS}h after its \`generated_at\`).`,
    `- **Last job result:** ${lastRun ? lastRun.result || "(empty)" : "none -- the job's log is missing"}`,
    ...(ledger?.fetchFailed
      ? ["- **Fetch failed:** `git fetch origin develop` failed, so the last known copy of origin/develop was used; the age above may be out of date."]
      : []),
    "",
    "## What to do",
    "",
    "See \"Scheduled approval-ledger export (T-0434)\" in `tools/board/ops/README.md`.",
    "",
    "1. `systemctl --user status board-ledger-export.timer board-ledger-export.service` and",
    "   `journalctl --user -u board-ledger-export.service -n 50` -- is the timer running, and why did the last run fail?",
    `2. Read \`${logDir}/latest.log\`.`,
    "3. Run `npm run export:ledger:scheduled` in `tools/board` by hand on develop to refresh the ledger now.",
    "",
    "## Acceptance",
    "",
    "- [ ] The ledger on origin/develop is under 18h old and the job has run in the last 9h",
    "",
    "The board retires this card by itself once both checks are good again."
  ];
  return {
    title: "Approval ledger on develop is stale or its refresh stopped running",
    status: "ready",
    priority: "P1",
    phase: 7,
    agent: "dispatch",
    depends_on: [],
    deliverable_type: "code",
    body: lines.join("\n")
  };
}

export function createApprovalLedgerWatch({
  store,
  idAllocator,
  repoRoot,
  tasksDir,
  taskStoreKind = "fs",
  hub,
  enabled = approvalLedgerWatchEnabledFromEnv(),
  intervalMs = WATCH_INTERVAL_MS,
  now = () => new Date(),
  startedAt = now(),
  logDir = ledgerExportLogDir(),
  readLedgerFn = () => defaultReadLedger({ repoRoot }),
  readLastRunFn = () => defaultReadLastRun({ logDir }),
  createCardFn = createCardDefault,
  logger = console
}) {
  let timer = null;
  let running = false;

  async function findOpenAlert() {
    const tasks = await store.list();
    return tasks.find((t) => typeof t.body === "string" && t.body.includes(ALERT_MARKER) && !CLOSED_STATUSES.has(t.status)) ?? null;
  }

  async function tick() {
    if (!enabled) return null;
    if (running) return null;
    running = true;
    try {
      const ledger = await readLedgerFn();
      const lastRun = await readLastRunFn();
      const at = now();
      const evaluation = evaluateLedgerWatch({ ledger, lastRun, now: at, startedAt });
      const open = await findOpenAlert();

      if (!evaluation.alert) {
        if (open) {
          await store.update(open.id, { status: "retired" });
          logger.log(`assembled-board: approval-ledger watch retired ${open.id} -- ledger and export job are healthy again`);
        }
        return evaluation;
      }
      if (open) return evaluation;

      const fields = draftAlertCard({ evaluation, ledger, lastRun, now: at, logDir });
      const created = await createCardFn({ store, idAllocator, repoRoot, tasksDir, fields, taskStoreKind, hub });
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
    if (!enabled || timer) return;
    tick();
    timer = setInterval(() => {
      tick();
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
    tick,
    start,
    stop,
    get enabled() {
      return enabled;
    }
  };
}

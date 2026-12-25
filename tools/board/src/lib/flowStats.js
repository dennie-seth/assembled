export const STATUS_KEYS = [
  "backlog",
  "ready",
  "in-progress",
  "validation",
  "review",
  "done",
  "blocked",
  "retired"
];

const FAIL_NOTE_RE = /^## Validation: FAIL \(/gm;
const PASS_NOTE_RE = /^## Validation: PASS \(/gm;
const RECOVERED_NOTE_RE = /^## Recovered \(/gm;
const RETRY_CAP_TEXT_RE = /Auto-retry limit reached/;

const VERDICT_NOTE_RE = /^## Validation: (FAIL|PASS) \(([^)]*)\)/gm;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The rolling windows reported next to the lifetime figures, in days. */
export const REWORK_WINDOWS_DAYS = [7, 30];

/**
 * Rework over the last `days`, up to and including `now`. A lifetime rate barely moves once there
 * are hundreds of notes behind it, so it can't say whether anything got better. `topCard` is the
 * card with most FAILs in the window: one card can account for most of a rate. Notes whose
 * timestamp can't be read, or lies in the future, are in no window and are counted in `undated`.
 */
export function reworkWindow(tasks, { days, now = new Date() }) {
  const end = now.getTime();
  const start = end - days * DAY_MS;
  let failCount = 0;
  let passCount = 0;
  let undated = 0;
  let topCard = null;

  for (const task of tasks) {
    let cardFails = 0;
    for (const [, verdict, timestamp] of (task.body ?? "").matchAll(VERDICT_NOTE_RE)) {
      const at = Date.parse(timestamp);
      if (Number.isNaN(at) || at > end) {
        undated += 1;
      } else if (at >= start) {
        if (verdict === "FAIL") cardFails += 1;
        else passCount += 1;
      }
    }
    failCount += cardFails;
    if (cardFails > (topCard?.failCount ?? 0)) topCard = { id: task.id, failCount: cardFails };
  }

  const reworkSample = failCount + passCount;
  return {
    days,
    reworkTotal: failCount,
    passTotal: passCount,
    reworkSample,
    reworkRate: reworkSample > 0 ? failCount / reworkSample : 0,
    topCard,
    undated
  };
}

function countMatches(text, re) {
  return (text.match(re) ?? []).length;
}

/**
 * Aggregates flow-health signals purely from the existing card corpus (`store.list()`'s
 * output) -- current `status`, and the timestamped `## <heading> (<ts>)` notes
 * `runOrchestrator.js`'s `appendNote` already writes on every validation/recovery event. No new
 * persisted transition log, no I/O of its own.
 */
export function computeFlowStats(tasks, { now = new Date() } = {}) {
  const byStatus = Object.fromEntries(STATUS_KEYS.map((key) => [key, 0]));
  let reworkTotal = 0;
  let passTotal = 0;
  let recoveredTotal = 0;
  let retryCapBlockedCount = 0;
  let doneReworkTotal = 0;

  for (const task of tasks) {
    if (task.status in byStatus) {
      byStatus[task.status] += 1;
    }

    const body = task.body ?? "";
    const failCount = countMatches(body, FAIL_NOTE_RE);
    const passCount = countMatches(body, PASS_NOTE_RE);

    reworkTotal += failCount;
    passTotal += passCount;
    recoveredTotal += countMatches(body, RECOVERED_NOTE_RE);

    if (task.status === "done") {
      doneReworkTotal += failCount;
    }
    if (task.status === "blocked" && RETRY_CAP_TEXT_RE.test(body)) {
      retryCapBlockedCount += 1;
    }
  }

  const reworkSample = reworkTotal + passTotal;

  return {
    totalCards: tasks.length,
    byStatus,
    reworkTotal,
    passTotal,
    reworkSample,
    reworkRate: reworkSample > 0 ? reworkTotal / reworkSample : 0,
    reworkWindows: REWORK_WINDOWS_DAYS.map((days) => reworkWindow(tasks, { days, now })),
    recoveredTotal,
    retryCapBlockedCount,
    avgReworkPerDoneCard: byStatus.done > 0 ? doneReworkTotal / byStatus.done : 0
  };
}

/**
 * Quiet hours (T-0485): standing owner rule -- no agent work is started, retried or continued
 * between 00:00 and 10:00 Europe/Budapest, because the laptop is audible at night.
 *
 * One pure module decides. It takes an instant (epoch ms) and answers whether it is quiet and
 * when the relevant quiet period starts and ends. The zone is resolved through `Intl`, never a
 * fixed offset and never the host's zone, so clock changes (23:00Z->08:00Z in March, 22:00Z->
 * 09:00Z in October) and a host running in UTC both come out right.
 *
 * A custom window edge in the repeated October hour: a start means the first occurrence, an end the
 * second. An edge in the hour skipped in March means the moment the clock jumps (RUN-6).
 *
 * Fail-safe: a malformed `BOARD_QUIET_HOURS` falls back to the default window, never to "no
 * quiet hours". Only the literal `off` disables it.
 */

export const QUIET_HOURS_TIME_ZONE = "Europe/Budapest";
export const DEFAULT_QUIET_HOURS = "00:00-10:00";
export const QUIET_HOURS_ENV_VAR = "BOARD_QUIET_HOURS";

const DAY_MS = 24 * 3600_000;

const partsFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: QUIET_HOURS_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit"
});

/** Local wall-clock reading of `ms` in Budapest, as if it were UTC (ms precision dropped to s). */
function localAsUtcMs(ms) {
  const p = {};
  for (const { type, value } of partsFormat.formatToParts(new Date(ms))) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/**
 * Epoch ms of the given Budapest wall-clock time. `dayStartUtc` is Date.UTC(y, m, d) of the local date.
 * `edge` is "start" or "end" and only matters at a clock change (RUN-6):
 *  - a time in the repeated October hour: a start is its first occurrence, an end its second;
 *  - a time in the skipped March hour: the moment the clock jumps, for both.
 */
function zonedInstant(dayStartUtc, minutesOfDay, edge) {
  const wanted = dayStartUtc + minutesOfDay * 60_000;
  const offsetAt = (t) => localAsUtcMs(t) - Math.floor(t / 1000) * 1000;
  const before = offsetAt(wanted - DAY_MS);
  const after = offsetAt(wanted + DAY_MS);
  const candidates = [...new Set([wanted - before, wanted - after])].sort((a, b) => a - b);
  const valid = candidates.filter((c) => localAsUtcMs(c) === wanted);
  if (valid.length === 1) return valid[0];
  if (valid.length === 2) return edge === "start" ? valid[0] : valid[1];
  // Skipped time: bisect (to the second) for the first instant already on the post-change offset.
  let lo = candidates[0];
  let hi = candidates[candidates.length - 1];
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (offsetAt(mid) === after) hi = mid;
    else lo = mid;
  }
  return hi;
}

const TIME_RE = /^(\d{1,2}):(\d{2})$/;

function parseClock(text) {
  const m = TIME_RE.exec(text);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function buildConfig(raw) {
  const [a, b, ...rest] = String(raw).split("-");
  if (rest.length > 0 || b === undefined) return null;
  const startMinutes = parseClock(a.trim());
  const endMinutes = parseClock(b.trim());
  if (startMinutes === null || endMinutes === null || startMinutes === endMinutes) return null;
  return { enabled: true, startMinutes, endMinutes, raw: `${a.trim()}-${b.trim()}` };
}

/** Parses a `BOARD_QUIET_HOURS` value. `off` disables; anything unparseable warns once and uses the default. */
export function parseQuietHours(raw, { logger = console } = {}) {
  const text = raw === undefined || raw === null ? "" : String(raw).trim();
  if (text === "") return buildConfig(DEFAULT_QUIET_HOURS);
  if (text.toLowerCase() === "off") return { enabled: false, startMinutes: 0, endMinutes: 0, raw: "off" };
  const parsed = buildConfig(text);
  if (parsed) return parsed;
  logger.warn?.(
    `quiet hours: ignoring malformed ${QUIET_HOURS_ENV_VAR}=${JSON.stringify(text)} -- using the default ${DEFAULT_QUIET_HOURS} (use "off" to disable)`
  );
  return buildConfig(DEFAULT_QUIET_HOURS);
}

export function quietHoursFromEnv({ env = process.env, logger = console } = {}) {
  return parseQuietHours(env[QUIET_HOURS_ENV_VAR], { logger });
}

/**
 * Every window interval around `ms`: [{startMs, endMs}], ordered, covering two days back through +3 days.
 * Two days back, not one: at the October change a window crossing midnight (02:45-02:15) joins with its
 * neighbours into a period of about 48 hours, so after local midnight the period's first day is two days
 * back. Looking back only one day would report a later start for the same period.
 */
function windowsAround(ms, config) {
  const local = new Date(localAsUtcMs(ms));
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const crossesMidnight = config.endMinutes < config.startMinutes;
  const out = [];
  for (let d = -2; d <= 3; d++) {
    const day = today + d * DAY_MS;
    out.push({
      startMs: zonedInstant(day, config.startMinutes, "start"),
      endMs: zonedInstant(day + (crossesMidnight ? DAY_MS : 0), config.endMinutes, "end")
    });
  }
  return mergePeriods(out);
}

/**
 * Drops windows that are empty at a clock change (end <= start, e.g. 02:10-02:50 on the March day
 * whose 02:xx is skipped), then joins windows that overlap or touch into one period, so a reported
 * end is a moment at which work may really resume (RUN-6).
 */
function mergePeriods(windows) {
  const sorted = windows.filter((w) => w.endMs > w.startMs).sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const w of sorted) {
    const last = merged[merged.length - 1];
    if (last && w.startMs <= last.endMs) last.endMs = Math.max(last.endMs, w.endMs);
    else merged.push({ ...w });
  }
  return merged;
}

/**
 * `{ quiet, startMs, endMs }`. While quiet, the period is the current one; otherwise the next one.
 * Disabled config: `{ quiet: false, startMs: null, endMs: null }`. A period is [start, end): 00:00
 * is quiet, 10:00 is not.
 */
export function quietState(ms, config) {
  if (!config?.enabled) return { quiet: false, startMs: null, endMs: null };
  const windows = windowsAround(ms, config);
  const current = windows.find((w) => w.startMs <= ms && ms < w.endMs);
  if (current) return { quiet: true, ...current };
  const next = windows.find((w) => w.startMs > ms);
  return { quiet: false, ...next };
}

const labelFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: QUIET_HOURS_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit"
});

/** "2026-12-28 10:00 Europe/Budapest" */
export function formatBudapest(ms) {
  const p = {};
  for (const { type, value } of labelFormat.formatToParts(new Date(ms))) p[type] = value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${QUIET_HOURS_TIME_ZONE}`;
}

/**
 * Whether a phase (or run) budget of `budgetMs` starting at `nowMs` ends strictly before the next quiet
 * start (work must end before midnight, not at it). `neverFits` means the budget is longer than the whole span between quiet periods, so
 * waiting will not help. Returns `{ fits, quiet, nextStartMs, resumeMs, neverFits }`; `resumeMs` is
 * when the quiet period (current, or the next one) ends.
 */
export function checkPhaseFits(nowMs, budgetMs, config) {
  const state = quietState(nowMs, config);
  if (!config?.enabled) return { fits: true, quiet: false, nextStartMs: null, resumeMs: null, neverFits: false };
  if (state.quiet) {
    return { fits: false, quiet: true, nextStartMs: state.startMs, resumeMs: state.endMs, neverFits: false };
  }
  const afterResume = quietState(state.endMs, config);
  const daySpanMs = afterResume.startMs - state.endMs;
  return {
    fits: nowMs + budgetMs < state.startMs,
    quiet: false,
    nextStartMs: state.startMs,
    resumeMs: state.endMs,
    neverFits: budgetMs >= daySpanMs
  };
}

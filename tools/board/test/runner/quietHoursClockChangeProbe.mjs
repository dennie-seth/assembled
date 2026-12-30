// Child-process probe for quietHoursClockChange.test.js: prints window edges as JSON under the host TZ it was given.
import { parseQuietHours, quietState } from "../../src/runner/quietHours.js";

const cfg = (v) => parseQuietHours(v, { logger: { warn() {} } });
const iso = (ms) => new Date(ms).toISOString();

console.log(
  JSON.stringify({
    repeatedStart: iso(quietState(Date.parse("2027-10-30T20:00:00Z"), cfg("02:30-10:00")).startMs),
    repeatedEnd: iso(quietState(Date.parse("2027-10-30T21:00:00Z"), cfg("22:00-02:30")).endMs),
    skippedStart: iso(quietState(Date.parse("2027-03-27T20:00:00Z"), cfg("02:30-10:00")).startMs),
    skippedEnd: iso(quietState(Date.parse("2027-03-27T21:00:00Z"), cfg("22:00-02:30")).endMs)
  })
);

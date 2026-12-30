import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseQuietHours, quietState, checkPhaseFits } from "../../src/runner/quietHours.js";

// T-0500: custom windows whose start or end falls in a repeated (October) or skipped (March) hour.
// Rule (RUN-6): a start in the repeated hour means its first occurrence, an end in it the second.
// A start or end in the skipped hour means the moment the clock jumps.
const cfg = (v) => parseQuietHours(v, { logger: { warn() {} } });
const iso = (s) => Date.parse(s);
const at = (ms) => new Date(ms).toISOString();

describe("custom windows at the October clock change (02:00-03:00 happens twice, 00:00Z-01:00Z then 01:00Z-02:00Z)", () => {
  it("a start in the repeated hour is its first occurrence", () => {
    const s = quietState(iso("2027-10-30T20:00:00Z"), cfg("02:30-10:00"));
    expect(at(s.startMs)).toBe("2027-10-31T00:30:00.000Z");
    expect(at(s.endMs)).toBe("2027-10-31T09:00:00.000Z");
  });

  it("is quiet from the first 02:30, not only from the second", () => {
    const c = cfg("02:30-10:00");
    expect(quietState(iso("2027-10-31T00:29:59Z"), c).quiet).toBe(false);
    expect(quietState(iso("2027-10-31T00:30:00Z"), c).quiet).toBe(true);
    expect(quietState(iso("2027-10-31T01:30:00Z"), c).quiet).toBe(true);
  });

  it("an end in the repeated hour is its second occurrence", () => {
    const s = quietState(iso("2027-10-30T21:00:00Z"), cfg("22:00-02:30"));
    expect(at(s.endMs)).toBe("2027-10-31T01:30:00.000Z");
    expect(quietState(iso("2027-10-31T01:29:59Z"), cfg("22:00-02:30")).quiet).toBe(true);
    expect(quietState(iso("2027-10-31T01:30:00Z"), cfg("22:00-02:30")).quiet).toBe(false);
  });

  it("an ordinary day is unchanged", () => {
    const s = quietState(iso("2027-10-29T20:00:00Z"), cfg("02:30-10:00"));
    expect(at(s.startMs)).toBe("2027-10-30T00:30:00.000Z");
  });
});

describe("custom windows at the March clock change (02:00-03:00 is skipped, the jump is at 01:00Z)", () => {
  it("a start in the skipped hour is the moment the clock jumps", () => {
    const s = quietState(iso("2027-03-27T20:00:00Z"), cfg("02:30-10:00"));
    expect(at(s.startMs)).toBe("2027-03-28T01:00:00.000Z");
  });

  it("an end in the skipped hour is the moment the clock jumps", () => {
    const s = quietState(iso("2027-03-27T21:00:00Z"), cfg("22:00-02:30"));
    expect(at(s.endMs)).toBe("2027-03-28T01:00:00.000Z");
  });
});

describe("windows that do not exist or that overlap at a clock change (fix round)", () => {
  it("02:10-02:50 on 2027-03-28 is empty: the next window is the following day's, and a 40-minute phase at 00:50Z fits", () => {
    const c = cfg("02:10-02:50");
    const s = quietState(iso("2027-03-28T00:50:00Z"), c);
    expect(s.quiet).toBe(false);
    expect(at(s.startMs)).toBe("2027-03-29T00:10:00.000Z");
    expect(checkPhaseFits(iso("2027-03-28T00:50:00Z"), 40 * 60_000, c).fits).toBe(true);
  });

  it("02:10-03:00 on 2027-03-28 is empty too (03:00 is the jump)", () => {
    const c = cfg("02:10-03:00");
    const s = quietState(iso("2027-03-28T00:50:00Z"), c);
    expect(s.quiet).toBe(false);
    expect(at(s.startMs)).toBe("2027-03-29T00:10:00.000Z");
  });

  it("windows that overlap in October count as one period: 02:45-02:15 at 2027-10-31T00:50Z", () => {
    const s = quietState(iso("2027-10-31T00:50:00Z"), cfg("02:45-02:15"));
    expect(s.quiet).toBe(true);
    expect(at(s.startMs)).toBe("2027-10-30T00:45:00.000Z");
    expect(at(s.endMs)).toBe("2027-11-01T01:15:00.000Z");
  });

  it("windows that touch in March count as one period", () => {
    // 02:30-02:00 crosses midnight; the 02:30 start and the 02:00 end of the next day both land at 01:00Z on 03-28.
    const inside = quietState(iso("2027-03-28T01:00:00Z"), cfg("02:30-02:00"));
    expect(inside.quiet).toBe(true);
    // 03-27 01:30Z..03-28 01:00Z touches 03-28 01:00Z..03-29 00:00Z: one period, ending at the later end.
    expect(at(inside.startMs)).toBe("2027-03-27T01:30:00.000Z");
    expect(at(inside.endMs)).toBe("2027-03-29T00:00:00.000Z");
  });
});

describe("default window", () => {
  it("is unchanged at both clock changes", () => {
    const d = cfg("00:00-10:00");
    expect(at(quietState(iso("2027-03-27T12:00:00Z"), d).endMs)).toBe("2027-03-28T08:00:00.000Z");
    expect(at(quietState(iso("2027-10-30T12:00:00Z"), d).endMs)).toBe("2027-10-31T09:00:00.000Z");
  });
});

describe("same results under different host zones", () => {
  const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), "quietHoursClockChangeProbe.mjs");
  const run = (tz) =>
    JSON.parse(execFileSync(process.execPath, [probe], { env: { PATH: process.env.PATH, TZ: tz }, encoding: "utf8" }));

  it("TZ=UTC and TZ=America/New_York agree, with the documented values", () => {
    const utc = run("UTC");
    expect(run("America/New_York")).toEqual(utc);
    expect(utc).toEqual({
      repeatedStart: "2027-10-31T00:30:00.000Z",
      repeatedEnd: "2027-10-31T01:30:00.000Z",
      skippedStart: "2027-03-28T01:00:00.000Z",
      skippedEnd: "2027-03-28T01:00:00.000Z"
    });
  });
});

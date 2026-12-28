import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseQuietHours, quietState } from "../../src/runner/quietHours.js";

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

import { describe, it, expect } from "vitest";
import { parseQuietHours, quietState } from "../../src/runner/quietHours.js";

// T-0530: a joined quiet period keeps one start time after local midnight.
// 02:45-02:15 joins at the October change into 2027-10-30T00:45Z .. 2027-11-01T01:15Z.
const cfg = (v) => parseQuietHours(v, { logger: { warn() {} } });
const iso = (s) => Date.parse(s);
const at = (ms) => new Date(ms).toISOString();

describe("a joined period reports the same start and end throughout", () => {
  const c = cfg("02:45-02:15");
  for (const moment of [
    "2027-10-30T00:45:00Z",
    "2027-10-30T20:00:00Z",
    "2027-10-31T00:50:00Z",
    "2027-10-31T12:00:00Z",
    "2027-10-31T22:59:00Z",
    "2027-10-31T23:30:00Z",
    "2027-11-01T00:30:00Z",
    "2027-11-01T01:14:00Z"
  ]) {
    it(`at ${moment}`, () => {
      const s = quietState(iso(moment), c);
      expect(s.quiet).toBe(true);
      expect(at(s.startMs)).toBe("2027-10-30T00:45:00.000Z");
      expect(at(s.endMs)).toBe("2027-11-01T01:15:00.000Z");
    });
  }

  it("is not quiet at the end of the period", () => {
    expect(quietState(iso("2027-11-01T01:15:00Z"), c).quiet).toBe(false);
  });
});

describe("ordinary days are unchanged", () => {
  it("default window", () => {
    const s = quietState(iso("2027-06-10T05:00:00Z"), cfg(""));
    expect(at(s.startMs)).toBe("2027-06-09T22:00:00.000Z");
    expect(at(s.endMs)).toBe("2027-06-10T08:00:00.000Z");
  });

  it("22:00-02:30", () => {
    const s = quietState(iso("2027-06-10T23:30:00Z"), cfg("22:00-02:30"));
    expect(at(s.startMs)).toBe("2027-06-10T20:00:00.000Z");
    expect(at(s.endMs)).toBe("2027-06-11T00:30:00.000Z");
  });
});

describe("March change", () => {
  it("02:10-02:50 on 2027-03-28 does not exist; the next window is the following day", () => {
    const s = quietState(iso("2027-03-28T00:50:00Z"), cfg("02:10-02:50"));
    expect(s.quiet).toBe(false);
    expect(at(s.startMs)).toBe("2027-03-29T00:10:00.000Z");
  });
});

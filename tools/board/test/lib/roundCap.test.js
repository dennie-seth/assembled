import { describe, it, expect } from "vitest";
import {
  ROUND_FIELD,
  ROUND_CAP,
  RESCOPE_MARKERS,
  RESCOPE_RECORD_FIELDS,
  roundsSinceDeliverable,
  roundCapReached,
  codexAnswerUsedOn,
  codexLiftRecordedComment,
  isCodexAnswer,
  isSameReference,
  isRescopeMarker,
  parseCodexAnswer,
  rescopeRecord,
  roundCapParkedComment,
  rescopeRecordedComment,
  RoundCapExceededError,
  assertRoundCapClear
} from "../../src/lib/roundCap.js";

/**
 * The experiment-round cap (T-0344, docs/board-invariants.md). A "round" is one full re-launch
 * of a card after a settled verdict -- distinct from an "attempt", the bounded implementer/
 * reviewer retry loop *inside* one round (runOrchestrator.js's `attempts`/`max_attempts`,
 * T-0343). Motivated by T-0272/T-0317 (twelve rounds, 84 attempts against a mechanism wrong
 * from round one) and T-0259 (thirteen sessions) -- nothing forced a human to look up until the
 * cost was already spent.
 */

function makeTask(overrides = {}) {
  return { id: "T-0001", round: 0, rescoped_by: null, rescoped_at: null, ...overrides };
}

describe("roundCap constants", () => {
  it("caps rounds at 2 -- the exact bound this card's title specifies", () => {
    expect(ROUND_CAP).toBe(2);
  });

  it("names the frontmatter field as 'round'", () => {
    expect(ROUND_FIELD).toBe("round");
  });

  it("names the rescope record fields", () => {
    expect(RESCOPE_RECORD_FIELDS).toEqual(["rescoped_by", "rescoped_at"]);
  });

  it("names the rescope markers", () => {
    expect(RESCOPE_MARKERS).toEqual(["rescoped", "/rescope"]);
  });
});

describe("roundsSinceDeliverable", () => {
  it("defaults to 0 when the field is absent", () => {
    expect(roundsSinceDeliverable({})).toBe(0);
  });

  it("defaults to 0 when the field is null", () => {
    expect(roundsSinceDeliverable({ round: null })).toBe(0);
  });

  it("defaults to 0 for a non-integer value", () => {
    expect(roundsSinceDeliverable({ round: "2" })).toBe(0);
  });

  it("returns the stored integer", () => {
    expect(roundsSinceDeliverable({ round: 1 })).toBe(1);
    expect(roundsSinceDeliverable({ round: 2 })).toBe(2);
  });
});

describe("roundCapReached", () => {
  it("is false below the cap", () => {
    expect(roundCapReached(makeTask({ round: 0 }))).toBe(false);
    expect(roundCapReached(makeTask({ round: 1 }))).toBe(false);
  });

  it("is true at and above the cap", () => {
    expect(roundCapReached(makeTask({ round: 2 }))).toBe(true);
    expect(roundCapReached(makeTask({ round: 3 }))).toBe(true);
  });

  it("is false for a fresh card with no round history -- never retroactive", () => {
    expect(roundCapReached(makeTask({ round: undefined }))).toBe(false);
  });
});

describe("isRescopeMarker", () => {
  it.each(["rescoped", "RESCOPED", "  Rescoped  ", "/rescope", "/RESCOPE"])(
    "matches %s as the whole first non-empty line",
    (text) => {
      expect(isRescopeMarker(text)).toBe(true);
    }
  );

  it("allows explanatory prose underneath the marker", () => {
    expect(isRescopeMarker("RESCOPED\n\nSwitching to the two-tier compositing approach.")).toBe(true);
  });

  it("does not match a comment that merely discusses re-scoping", () => {
    expect(isRescopeMarker("not rescoped yet -- still deciding the new approach")).toBe(false);
  });

  it("does not match an empty or non-string value", () => {
    expect(isRescopeMarker("")).toBe(false);
    expect(isRescopeMarker(null)).toBe(false);
    expect(isRescopeMarker(undefined)).toBe(false);
  });
});

describe("an answer from Codex", () => {
  const text = (...lines) => ["CODEX ANSWER", ...lines].join("\n");
  const CARD = "Card: T-0344";
  const ANSWER = "Answer: review/ANSWER-1.md";
  const REASON = "Reason: The last round missed one test.";
  const NEXT = "Next round: Add that test before the code.";

  it.each(["CODEX ANSWER", "codex answer", "\n\n  Codex Answer  \nCard: T-0344"])(
    "is recognised by its first line: %j",
    (value) => {
      expect(isCodexAnswer(value)).toBe(true);
    }
  );

  it.each(["Codex answered", "The CODEX ANSWER is no", "See below\nCODEX ANSWER", "", null, undefined])(
    "is not recognised in %j",
    (value) => {
      expect(isCodexAnswer(value)).toBe(false);
    }
  );

  it("reads the four fields in any order; the long ones may go over several lines", () => {
    expect(parseCodexAnswer(text(REASON, "It is a small one.", "", CARD, ANSWER, NEXT))).toEqual({
      card: "T-0344",
      answer: "review/ANSWER-1.md",
      reason: "The last round missed one test.\nIt is a small one.",
      nextRound: "Add that test before the code."
    });
  });

  it.each([
    ["a field twice", text(CARD, ANSWER, REASON, REASON, NEXT), /twice/],
    ["a loose line", text("Yes, go on.", CARD, ANSWER, REASON, NEXT), /belongs to no field/],
    ["a second line after the reference", text(CARD, ANSWER, "and another one", REASON, NEXT), /belongs to no field/],
    ["nothing but the marker", "CODEX ANSWER", /"Card:" is missing/],
    ["another first line", [CARD, ANSWER, REASON, NEXT].join("\n"), /the first line is not/],
    ["a misspelled field", text(CARD, ANSWER, REASON, "Nxt round: Add that test first."), /"Next round:" is missing/],
    ["two words and signs", text(CARD, ANSWER, "Reason: go on -- !", NEXT), /"Reason:" needs at least three words/]
  ])("names the problem of %s", (_name, value, problem) => {
    expect(parseCodexAnswer(value).problem).toMatch(problem);
  });

  it("counts words over several lines and in any script, and is quick on long texts", () => {
    expect(parseCodexAnswer(text(CARD, ANSWER, "Reason: Один", "тест", "забыт", NEXT)).problem).toBeUndefined();
    const started = Date.now();
    const long = `${"a".repeat(4000)}${" ".repeat(4000)}b`;
    expect(parseCodexAnswer(text(CARD, ANSWER, `Reason: ${long}`, NEXT)).problem).toMatch(/three words/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  const F = "review/day-1/ANSWER-1.md";
  it.each([
    "review/day-1/answer-1.MD",
    "review\\day-1\\ANSWER-1.md",
    "F:\\work\\review\\day-1\\ANSWER-1.md",
    "/mnt/f/work/review/day-1/ANSWER-1.md",
    "file:///F:/work/review/day-1/ANSWER-1.md",
    "https://example.com/blob/main/review/day-1/ANSWER-1.md",
    "day-1/ANSWER-1.md",
    "ANSWER-1.md",
    "review/day-1/ANSWER-1",
    "review/day-1/ANSWER-1.txt",
    "review/day-1/ANSWER-1.markdown",
    "review/day-1/ANSWER-1.review-response",
    "review/day-1/ANSWER-1.7z",
    "review/day-1/ANSWER-1.final.md",
    "review/day-1/ANSWER-1-.md"
  ])("takes %s for the same file, whichever of the two comes first", (other) => {
    expect(isSameReference(F, other)).toBe(true);
    expect(isSameReference(other, F)).toBe(true);
  });

  it.each([
    [F, "review/day-1/ANSWER-2.md"],
    [F, "review/day-2/ANSWER-1.md"],
    [F, "review/day-1/ANSWER-11.md"],
    [F, "review/day-1/XANSWER-1.md"],
    ["https://github.com/o/r/pull/5#issuecomment-1", "https://github.com/o/r/pull/5#issuecomment-2"],
    ["https://example.md:443/first.md", "https://example.md:443/second.md"],
    ["PR-535", "PR-536"],
    ["v1.2", "v1.3"],
    ["review/_a.md", "review/b_a.md"]
  ])("tells %s from %s", (one, other) => {
    expect(isSameReference(one, other)).toBe(false);
  });

  it.each([
    ["https://example.org/a.md", "http://EXAMPLE.org:443/a.md"],
    ["https://example.org/ANSWER-1", "https://example.org/ANSWER-1.md"],
    ["https://github.com/o/r/pull/5#issuecomment-1", "https://github.com/o/r/issues/5#issuecomment-1"]
  ])("takes %s and %s for the same page", (one, other) => {
    expect(isSameReference(one, other)).toBe(true);
  });

  const PAGE = "https://github.com/o/r/pull/5";
  it.each([`${PAGE}#issuecomment-1`, `${PAGE}#discussion_r1`, `${PAGE}#pullrequestreview-1`, "https://github.com/o/r/issues/5#issuecomment-1", PAGE])(
    "accepts the reference %j",
    (reference) => {
      expect(parseCodexAnswer(text(CARD, `Answer: ${reference}`, REASON, NEXT))).toMatchObject({ answer: reference });
    }
  );

  it.each([
    "https://example.org/ANSWER-1.md#issuecomment-1",
    "https://example.org/o/r/pull/5#issuecomment-1",
    "https://github.com.example.org/o/r/pull/5#issuecomment-1",
    "https://gist.github.com/o/r/pull/5#issuecomment-1",
    "https://github.com/o/r/blob/main/ANSWER-1.md#issuecomment-1",
    "https://github.com/o/r/blob/main/pull/5#discussion_r1",
    "https://github.com/o/r/pull/ANSWER-1.md#pullrequestreview-1"
  ])("refuses a comment's anchor on a page that has no such comments: %j", (reference) => {
    expect(parseCodexAnswer(text(CARD, `Answer: ${reference}`, REASON, NEXT)).problem).toMatch(/"Answer:" must be one file/);
  });

  it("is quick on a long answer and on a long reference", () => {
    const started = Date.now();
    expect(parseCodexAnswer(text(CARD, ANSWER, REASON, NEXT + "\nx".repeat(180000))).problem).toMatch(/longer than 10000/);
    expect(isSameReference(`a${"-".repeat(80000)}b`, F)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it.each(["review/a.rst#L5", "https://example.org/a.md#L5", "https://example.org/ANSWER-1#reason", "review/a.md:12", "thread:abc", "https://example.org", "https://example.org/a?b=1", "https://me@example.org/a", "review/my answer.md", '"review/a.md"', "`a.md`", "[a](b.md)", "review/\u0430.md", "a/..", "./review/a.md", "review//a.md", "review/b/../a.md", "review/a.md.", "review/a.md/", "review/---/a.md", "https://example.org/review//../a.md", "a%20b.md", "a".repeat(301)])(
    "refuses the reference %j",
    (reference) => {
      expect(parseCodexAnswer(text(CARD, `Answer: ${reference}`, REASON, NEXT)).problem).toMatch(/"Answer:" must be one file/);
    }
  );

  it("finds the card on which an answer was used, and trusts only the board's own record", () => {
    const lifted = codexLiftRecordedComment({ answer: F, recordedBy: "claude", liftedAt: "2027-01-01T12:00:00.000Z" });
    const cards = (author) => [{ id: "T-0001" }, { id: "T-0002", comments: [{ author, text: lifted }] }];
    expect(codexAnswerUsedOn(cards("assembled-board"), F)).toBe("T-0002");
    expect(codexAnswerUsedOn(cards("assembled-board"), "review/day-1/ANSWER-2.md")).toBe(null);
    expect(codexAnswerUsedOn(cards("someone"), F)).toBe(null);
    expect(codexAnswerUsedOn([], F)).toBe(null);
  });
});

describe("rescopeRecord", () => {
  it("resets the round counter to 0 and stamps who/when", () => {
    const record = rescopeRecord({ actor: "@DennieSeth", now: new Date("2026-09-10T12:00:00.000Z") });
    expect(record).toEqual({
      round: 0,
      rescoped_by: "@DennieSeth",
      rescoped_at: "2026-09-10T12:00:00.000Z"
    });
  });

  it("falls back to 'unknown' for an empty actor", () => {
    expect(rescopeRecord({ actor: "" }).rescoped_by).toBe("unknown");
  });
});

describe("roundCapParkedComment", () => {
  it("names the card, the round count, and the cap", () => {
    const text = roundCapParkedComment("T-0344", 2);
    expect(text).toContain("T-0344");
    expect(text).toMatch(/2 of 2/);
  });

  it("distinguishes a round (full re-launch) from an attempt (intra-run retry)", () => {
    const text = roundCapParkedComment("T-0344", 2);
    expect(text).toMatch(/round/i);
    expect(text).toMatch(/not auto-retry attempts/i);
  });

  it("names the discoverable human action to unblock the next round", () => {
    const text = roundCapParkedComment("T-0344", 2);
    expect(text).toMatch(/RESCOPED/);
  });

  it("shows the form for an answer from Codex, and is not one itself", () => {
    const text = roundCapParkedComment("T-0344", 2);
    expect(text).toMatch(/CODEX ANSWER\nCard: T-0344\nAnswer: .+\nReason: .+\nNext round: .+/);
    expect(isCodexAnswer(text)).toBe(false);
  });
});

describe("rescopeRecordedComment", () => {
  it("names who acknowledged the re-scope and when", () => {
    const text = rescopeRecordedComment({ actor: "@DennieSeth", rescopedAt: "2026-09-10T12:00:00.000Z" });
    expect(text).toContain("@DennieSeth");
    expect(text).toContain("2026-09-10T12:00:00.000Z");
  });
});

describe("RoundCapExceededError", () => {
  it("carries the task id and round count, with a message naming the required human action", () => {
    const err = new RoundCapExceededError("T-0344", 2);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("RoundCapExceededError");
    expect(err.taskId).toBe("T-0344");
    expect(err.round).toBe(2);
    expect(err.message).toMatch(/T-0344/);
    expect(err.message).toMatch(/RESCOPED/);
    expect(err.message).toContain("CODEX ANSWER\nCard: T-0344");
  });
});

describe("assertRoundCapClear", () => {
  function makeStore(tasks) {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    return { get: async (id) => byId.get(id) ?? null };
  }

  it("resolves for a card below the cap", async () => {
    const store = makeStore([makeTask({ id: "T-0001", round: 1 })]);
    await expect(assertRoundCapClear(store, "T-0001")).resolves.toBeUndefined();
  });

  it("resolves for a missing card -- store.update's 404 is the one to report, not this guard's", async () => {
    const store = makeStore([]);
    await expect(assertRoundCapClear(store, "T-9999")).resolves.toBeUndefined();
  });

  it("throws RoundCapExceededError for a card at the cap", async () => {
    const store = makeStore([makeTask({ id: "T-0001", round: 2 })]);
    await expect(assertRoundCapClear(store, "T-0001")).rejects.toBeInstanceOf(RoundCapExceededError);
  });

  it("resolves for a card at the cap that has since been rescoped (round reset to 0)", async () => {
    const store = makeStore([
      makeTask({ id: "T-0001", round: 0, rescoped_by: "@DennieSeth", rescoped_at: "2026-09-10T12:00:00.000Z" })
    ]);
    await expect(assertRoundCapClear(store, "T-0001")).resolves.toBeUndefined();
  });
});

import { describe, it, expect } from "vitest";
import { mergedWorkCheck, classifyCommitForCard } from "../../src/lib/vetAndReady.js";

/** T-0512: a closing line counts for every card in its list, and not when it is negated. */

const commit = (subject, body = "") => ({ subject, body });
const kind = (line, id) => classifyCommitForCard(commit("docs: x", line), id);
const none = async () => [];
const task = (id) => ({ id, title: id, body: "## Acceptance\n\n- [ ] A new file `tools/board/src/lib/neverBeenCommittedAnywhere.js` exists.\n" });

describe("a list counts for each number", () => {
  it.each([
    "Closes T-0480, T-0481",
    "Closes T-0480 and T-0481",
    "Implements T-0480, T-0481 and T-0482",
    "Completes cards #T-0480 & #T-0481",
    "CLOSES T-0480, T-0481"
  ])("%s", (line) => {
    expect(kind(line, "T-0480")).toBe("own");
    expect(kind(line, "T-0481")).toBe("own");
  });

  it("the last of three counts", () => {
    expect(kind("Implements T-0480, T-0481 and T-0482", "T-0482")).toBe("own");
  });

  it("two closing verbs on one line count for both", () => {
    expect(kind("Closes T-0480. Implements T-0481", "T-0480")).toBe("own");
    expect(kind("Closes T-0480. Implements T-0481", "T-0481")).toBe("own");
  });

  it("T-04811 in the list does not count for T-0481", () => {
    expect(kind("Closes T-0480, T-04811", "T-0481")).toBe("mention");
    expect(kind("Closes T-0480, T-04811", "T-0480")).toBe("own");
  });

  it("a list continued on the next line counts only up to the line break", () => {
    expect(kind("Closes T-0480,\nT-0481", "T-0481")).toBe("mention");
    expect(kind("Closes T-0480,\nT-0481", "T-0480")).toBe("own");
  });
});

describe("the list ends at other words", () => {
  it.each(["Implements T-0481 and references T-0480", "Closes T-0481, see T-0480"])("%s", (line) => {
    expect(kind(line, "T-0480")).toBe("mention");
    expect(kind(line, "T-0481")).toBe("own");
  });
});

describe("negated verbs do not count", () => {
  it.each([
    "Cannot implement T-0480",
    "Can't implement T-0480",
    "Does not fully implement T-0480",
    "Does not yet close T-0480",
    "Does not implement T-0480"
  ])("%s", (line) => {
    expect(kind(line, "T-0480")).toBe("mention");
  });

  it("a negated list counts for none of its numbers", () => {
    expect(kind("Does not close T-0480, T-0481", "T-0480")).toBe("mention");
    expect(kind("Does not close T-0480, T-0481", "T-0481")).toBe("mention");
    expect(kind("Cannot implement T-0480 and T-0481", "T-0481")).toBe("mention");
  });
});

describe("a negation reaches only its own clause", () => {
  it.each(["T-0481 is not done, closes T-0480", "Does not close T-0481 but implements T-0480"])("%s", (line) => {
    expect(kind(line, "T-0480")).toBe("own");
  });
});

describe("effect through mergedWorkCheck", () => {
  it("a card second in a closing list is skipped as possibly satisfied", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0481"),
      gitLogGrep: none,
      gitCommitMessages: async () => [commit("fix: stuff", "Closes T-0480, T-0481")]
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/already satisfied/);
  });

  it("a card named only in 'Cannot implement' is not skipped", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480"),
      gitLogGrep: none,
      gitCommitMessages: async () => [commit("docs: note", "Cannot implement T-0480")]
    });
    expect(result.ok).toBe(true);
  });
});
